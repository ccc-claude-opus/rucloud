// friendbook 前端：單頁 vanilla JS，只跟 /api 溝通
const $ = (id) => document.getElementById(id);
const api = async (path, opts = {}) => {
  const headers = { ...opts.headers };
  if (!(opts.body instanceof FormData)) headers['Content-Type'] = headers['Content-Type'] || 'application/json';
  const r = await fetch(path, {
    credentials: 'same-origin',
    ...opts,
    headers,
  });
  let data = {};
  try { data = await r.json(); } catch (e) { /* 精簡回應 */ }
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
};

const state = { me: null, tab: 'recommend', cursor: null, postId: null, mode: localStorage.getItem('viewMode') || 'markdown' };

// ---------- 工具 ----------

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// 行內 markdown（在已 escape 的字串上處理）：`code`、**粗體**、*斜體*、[文字](連結)、裸網址
function mdInline(e) {
  return e
    .replace(/`([^`\n]{1,200})`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]{1,200})\*\*/g, '<b>$1</b>')
    .replace(/\*([^*\n]{1,200})\*/g, '<i>$1</i>')
    .replace(/\[([^\]\n]{1,100})\]\((https?:\/\/[^)\s]{1,300})\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/(^|[\s(（])((?:https?:\/\/)[^\s<>()&#]+[^\s<>().,!?&#])/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
}

// 區塊化（逐行解析）+ GFM 表格 + TeX + mermaid：
//   markdown 主體交給 marked（GFM 表格、autolink、清單等），
//   TeX（$$…$$ / \(…\) / \[…\] / $…$）在 parse 前用 token 保護，輸出成 .math-tex 待 KaTeX 渲染，
//   ```mermaid 圍欄輸出後由 decorateRich() 換成 mermaid 圖（函式庫按需動態載入）。
function renderMd(raw) {
  if (!(window.marked && window.DOMPurify)) return renderPlain(raw); // 函式庫還沒載入就先純文字
  const math = [];
  const stripDelims = (t) => (t.startsWith('$$') || t.startsWith('\\[') || t.startsWith('\\('))
    ? t.slice(2, -2) : t.slice(1, -1);
  const protect = raw.replace(
    /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$[^\s$][^$\n]*?[^\s$]\$|\$[^\s$]\$)/g,
    (m) => {
      math.push(m);
      // 區塊數學獨立成段，行內數學原地保持
      return (m.startsWith('$$') || m.startsWith('\\['))
        ? `\n\n@@FBMATH${math.length - 1}@@\n\n`
        : `@@FBMATH${math.length - 1}@@`;
    });
  let html = marked.parse(protect, { gfm: true, breaks: true });
  html = html.replace(/@@FBMATH(\d+)@@/g, (m, i) => {
    const t = math[Number(i)] || '';
    const display = t.startsWith('$$') || t.startsWith('\\[');
    const inner = esc(stripDelims(t).slice(0, 500));
    return display
      ? `<div class="math-tex math-display" data-disp="1">${inner}</div>`
      : `<span class="math-tex" data-disp="0">${inner}</span>`;
  });
  return DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, ADD_ATTR: ['target', 'rel'] });
}

// 插入 DOM 後的富文本修飾：KaTeX 渲染數學式、mermaid 圖表按需載入並渲染
let mermaidLib = null;
function loadMermaid() {
  mermaidLib ||= new Promise((res) => {
    const s = document.createElement('script');
    s.src = 'vendor/mermaid.min.js';
    s.onload = () => {
      window.mermaid.initialize({ startOnLoad: false, theme: 'neutral' });
      res(window.mermaid);
    };
    s.onerror = () => res(null);
    document.head.appendChild(s);
  });
  return mermaidLib;
}

function decorateRich(root) {
  if (state.mode !== 'markdown') return;
  if (!(window.marked && window.DOMPurify)) { // 庫還在載，載好後重跑一次
    setTimeout(() => decorateRich(root), 200);
    return;
  }
  root.querySelectorAll('.math-tex').forEach((el) => {
    if (el.dataset.done) return;
    el.dataset.done = '1';
    try { window.katex.render(el.textContent, el, { displayMode: el.dataset.disp === '1', throwOnError: false }); }
    catch (e) { /* TeX 有錯就照原文顯示 */ }
  });
  const blocks = [...root.querySelectorAll('code.language-mermaid')];
  if (blocks.length) {
    const divs = blocks.map((c) => {
      const d = document.createElement('div');
      d.className = 'mermaid-source'; // 先文字呈現，避免語法錯誤時畫面爛掉
      d.textContent = c.textContent;
      c.closest('pre').replaceWith(d);
      return d;
    });
    loadMermaid().then((m) => {
      if (!m) return;
      m.run({ nodes: divs }).catch(() => { /* mermaid.run 失敗就維持原始碼顯示 */ });
    });
  }
}

// 純文字模式：保留換行；網址自動變連結（YouTube 之後再轉成嵌入影片），#標籤 一樣高亮
function renderPlain(text) {
  return esc(text)
    .split(/\n{2,}/)
    .map((b) => `<p>${mdInline(b.replace(/\n/g, '<br>'))}</p>`)
    .join('');
}

// 貼文文字渲染：markdown 或 純文字，兩種模式都保留換行；#標籤 高亮、YouTube 網址嵌影片
function renderText(text) {
  const html = state.mode === 'markdown' ? renderMd(text) : renderPlain(text);
  // 只在標籤外處理（視覺起頭是行首、空白或前一個標籤的結尾 >），連結等屬性內不會中招
  const tagged = html.replace(/(^|[\s(（>])#([^\s#<>]{1,24})/g, (m, pre, t) => `${pre}<span class="post-tag">#${t}</span>`);
  return embedifyYouTube(tagged);
}

// 影片網址轉 iframe（YouTube / Pornhub / XVideos），host+id 白名單，避免任意 iframe 注入
function videoEmbedSrc(href) {
  let u;
  try { u = new URL(href.replace(/&amp;/g, '&')); } catch { return null; }
  const host = u.hostname.replace(/^www\.|^m\./, '');
  if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    const id = u.searchParams.get('v') || (u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{6,})/) || [])[1];
    if (id && /^[\w-]{6,}$/.test(id)) return `https://www.youtube-nocookie.com/embed/${id}`;
  } else if (host === 'youtu.be') {
    const id = u.pathname.slice(1).split('/')[0];
    if (/^[\w-]{6,}$/.test(id)) return `https://www.youtube-nocookie.com/embed/${id}`;
  } else if (host === 'pornhub.com' || host === 'pornhubpremium.com') {
    const key = u.searchParams.get('viewkey') || (u.pathname.match(/^\/embed\/([A-Za-z0-9]+)/) || [])[1];
    if (key && /^[A-Za-z0-9]+$/.test(key)) return `https://www.pornhub.com/embed/${key}`;
  } else if (host === 'xvideos.com') {
    const id = (u.pathname.match(/^\/video[-.]?([A-Za-z0-9]+)/) || [])[1]
      || (u.pathname.match(/^\/embedframe\/([A-Za-z0-9]+)/) || [])[1];
    if (id && /^[A-Za-z0-9]+$/.test(id)) return `https://www.xvideos.com/embedframe/${id}`;
  }
  return null;
}
function embedifyYouTube(html) {
  return html.replace(/<a href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/g,
    (m, href, label) => {
      const src = videoEmbedSrc(href);
      if (!src) return m;
      const text = label.replace(/<[^>]+>/g, '').trim();
      const frame = `<div class="yt-embed"><iframe src="${src}" loading="lazy" title="${esc(href)}" allowfullscreen allow="encrypted-media; picture-in-picture" referrerpolicy="strict-origin-when-cross-origin"></iframe></div>`;
      return (text === href || text.startsWith('http')) ? frame : `${m}${frame}`;
    });
}

const avatarInitial = (name) => esc(((name || '?').match(/[a-z0-9]/i) || [])[0] || '?').toUpperCase();

function timeAgo(iso) {
  const s = (Date.now() - new Date(iso.replace(' ', 'T') + 'Z').getTime()) / 1000;
  if (s < 60) return '剛剛';
  if (s < 3600) return `${s / 60 | 0} 分鐘`;
  if (s < 86400) return `${s / 3600 | 0} 小時`;
  if (s < 86400 * 7) return `${s / 86400 | 0} 天`;
  return (iso || '').slice(0, 10);
}

// ---------- 貼文渲染 ----------

function postHTML(p) {
  const likeBtn = `
    <button class="act like ${p.likedByMe ? 'on' : ''}" data-post-act="like"
      data-id="${p.id}" data-liked="${p.likedByMe ? 1 : 0}">
      ♥ ${p.likes + (state.me && p.likedByMe ? 0 : 0)}</button>`;
  return `
  <article class="post" data-id="${p.id}">
    <div class="post-head">
      <span class="avatar" data-open-user="${esc(p.author.name)}">${avatarInitial(p.author.name)}</span>
      <span class="post-user" data-open-user="${esc(p.author.name)}">${esc(p.author.name)}</span>
      <span class="post-time">${timeAgo(p.createdAt)}</span>
    </div>
    <div class="post-text" data-open-post="${p.id}">${renderText(p.text)}</div>
    ${p.image ? `<img class="post-image" src="${esc(p.image)}" loading="lazy" alt="貼圖" data-open-post="${p.id}">` : ''}
    <div class="post-actions">
      ${likeBtn}
      <button class="act" data-open-post="${p.id}">💬 ${p.comments}</button>
      ${p.mine ? `<button class="act del" data-post-act="del" data-id="${p.id}">刪除</button>` : ''}
    </div>
  </article>`;
}

function renderFeed(res) {
  const feed = $('feed');
  if (!state.cursor) feed.innerHTML = '';
  if (!res.posts.length && !state.cursor) {
    feed.innerHTML = `<div class="empty">${{ following: '還沒追蹤任何人，去點別人的名字吧！', mine: '還沒發過筆記。', hot: '今天還沒有人被按讚。' }[state.tab] || '還沒有任何筆記，發第一篇吧！'}</div>`;
  }
  feed.insertAdjacentHTML('beforeend', res.posts.map(postHTML).join(''));
  decorateRich($('feed'));
  state.cursor = res.nextCursor;
  $('feed-more').hidden = !res.nextCursor;
}

async function loadFeed(reset = true) {
  if (reset) state.cursor = null;
  const res = await api(`/api/feed?tab=${state.tab}${state.cursor ? `&cursor=${state.cursor}` : ''}`);
  renderFeed(res);
}

function switchTab(tab) {
  state.tab = tab;
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $('feed').innerHTML = '<div class="empty">載入中…</div>';
  loadFeed().catch((e) => { $('feed').innerHTML = `<div class="empty">${esc(e.message)}</div>`; });
}

// ---------- 發文 ----------

const POST_MAX = 10000;

function composeCount() {
  const n = $('compose-text').value.length;
  const over = n > POST_MAX;
  $('compose-count').textContent = over
    ? `超過字數限制：${n} / ${POST_MAX}，請刪減後再發佈`
    : `${n} / ${POST_MAX}`;
  $('compose-count').classList.toggle('over', over);
  $('compose-go').disabled = over;
}

const openCompose = () => {
  $('compose-text').value = '';
  $('compose-msg').textContent = '';
  setComposeImage('');
  $('compose-modal').hidden = false;
  composeCount();
  $('compose-text').focus();
};
const closeCompose = () => { $('compose-modal').hidden = true; };

// ---------- 發文圖片（剪貼簿 ⌘V / 拖放 / 選圖）----------

function setComposeImage(url) {
  state.composeImage = url;
  $('compose-image').hidden = !url;
  if (url) $('compose-image-preview').src = url;
  $('compose-msg').textContent = url ? '' : $('compose-msg').textContent;
}

async function sendImage(file) {
  if (!IMAGE_TYPES_OK.includes(file.type)) { $('compose-msg').textContent = '只支援 jpeg / png / webp / gif'; return; }
  if (file.size > 5 * 1024 * 1024) { $('compose-msg').textContent = '圖片最大 5MB'; return; }
  const fd = new FormData();
  fd.append('image', file);
  try {
    const { url } = await api('/api/upload', { method: 'POST', body: fd });
    setComposeImage(url);
  } catch (e) { $('compose-msg').textContent = e.message; }
}

const IMAGE_TYPES_OK = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

async function sendPost() {
  const text = $('compose-text').value;
  if (text.length > POST_MAX) return; // 貼文前再檢查一次，超限不送出
  if (!text.trim() && !state.composeImage) { $('compose-msg').textContent = '寫點內容吧，或貼一張圖'; return; }
  try {
    await api('/api/posts', {
      method: 'POST',
      body: JSON.stringify({ text, image: state.composeImage || '' }),
    });
    closeCompose();
    switchTab(state.tab === 'mine' ? 'mine' : state.tab);
    loadFeed();
  } catch (e) { $('compose-msg').textContent = e.message; }
}

// ---------- 貼文詳情 ----------

async function openPost(id) {
  state.postId = id;
  $('post-modal').hidden = false;
  $('comment-input').focus();
  await refreshPost();
}

async function refreshPost() {
  try {
    const { post, comments, views } = await api(`/api/posts/${state.postId}`);
    $('post-detail').innerHTML = `
      ${postHTML(post)}
      <div class="post-time">${views} 次瀏覽</div>
      ${comments.map((c) => `
        <div class="comment">
          <div class="comment-head">
            <span class="comment-user" data-open-user="${esc(c.name)}">${esc(c.name)}</span>
            <span class="post-time">${timeAgo(c.created_at)}</span>
            ${c.mine ? `<button class="del" data-comment-del="${c.id}">刪除</button>` : ''}
          </div>
          <div class="post-text" style="font-size:14px">${renderText(c.text)}</div>
        </div>`).join('')}`;
    decorateRich($('post-detail'));
  } catch (e) {
    $('post-detail').innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}

const closePost = () => { $('post-modal').hidden = true; state.postId = null; };

async function sendComment() {
  const text = $('comment-input').value.trim();
  if (!text || !state.postId) return;
  try {
    await api(`/api/posts/${state.postId}/comments`, { method: 'POST', body: JSON.stringify({ text }) });
    $('comment-input').value = '';
    await refreshPost();
  } catch (e) { $('post-detail').innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}

// ---------- 個人頁 ----------

async function openProfile(name) {
  state.profileName = name;
  $('profile-modal').hidden = false;
  $('profile-body').innerHTML = '<div class="empty">載入中…</div>';
  try {
    const { user, followers, following, meFollows, isMe, posts } = await api(`/api/u/${encodeURIComponent(name)}`);
    $('profile-body').innerHTML = `
      <div class="profile-head">
        <div class="avatar">${avatarInitial(user.name)}</div>
        <div class="profile-name">${esc(user.name)}</div>
        <div class="profile-bio">${esc(user.bio || '這個人什麼都沒寫。')}</div>
        <div class="profile-stats">
          <span>追蹤者 ${followers}</span><span>追蹤中 ${following}</span><span>筆記 ${posts.length}</span>
        </div>
        ${!isMe ? `<button class="primary" id="follow-btn" data-follow="${user.id}" data-following="${meFollows ? 1 : 0}">${meFollows ? '取消追蹤' : '追蹤'}</button>` : ''}
      </div>
      ${posts.map(postHTML).join('') || '<div class="empty">還沒有任何筆記。</div>'}`;
    decorateRich($('profile-body'));
    state.profileData = { user, isMe };
  } catch (e) {
    $('profile-body').innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}

// ---------- 事件 ----------

document.body.addEventListener('click', async (ev) => {
  const t = ev.target;

  const openUser = t.closest('[data-open-user]');
  if (openUser) { ev.stopPropagation(); closePost(); $('dm-modal').hidden = true; $('ai-modal').hidden = true; return openProfile(openUser.dataset.openUser); }

  const openPostEl = t.closest('[data-open-post]');
  if (openPostEl) { ev.stopPropagation(); return openPost(Number(openPostEl.dataset.openPost)); }

  const act = t.closest('[data-post-act]');
  if (act) {
    const id = act.dataset.id;
    ev.stopPropagation();
    if (act.dataset.postAct === 'like') {
      try {
        const { liked, likes } = await api(`/api/posts/${id}/like`, { method: 'POST' });
        act.dataset.liked = liked ? 1 : 0;
        act.classList.toggle('on', liked);
        act.textContent = `♥ ${likes}`;
      } catch (e) { alert(e.message); }
    }
    if (act.dataset.postAct === 'del') {
      if (!confirm('刪掉這篇筆記？')) return;
      act.textContent = '刪除中…';
      try {
        await api(`/api/posts/${id}`, { method: 'DELETE' });
        loadFeed();
      } catch (e) { alert(e.message); }
    }
    return;
  }

  const cd = t.closest('[data-comment-del]');
  if (cd) { await api(`/api/comments/${cd.dataset.commentDel}`, { method: 'DELETE' }); return refreshPost(); }

  const fb = t.closest('[data-follow]');
  if (fb) {
    const { following } = await api(`/api/follow/${fb.dataset.follow}`, { method: 'POST' });
    fb.textContent = following ? '取消追蹤' : '追蹤';
    return;
  }
});

document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
$('feed-more').addEventListener('click', () => loadFeed(false));

// ---------- 檢視模式（純文字 / Markdown）----------

// ---------- 檢視模式（純文字 / 排版後）單鈕切換 ----------

function setMode(mode) {
  state.mode = mode;
  localStorage.setItem('viewMode', mode);
  const label = mode === 'markdown' ? '排版後' : '純文字';
  $('mode-toggle').textContent = label;
  loadFeed();                       // 重畫動態牆
  if (state.postId) refreshPost();  // 詳情視窗開著就重畫
  if (state.profileName) openProfile(state.profileName); // 個人頁開著就重畫
}
$('mode-toggle').addEventListener('click', () => setMode(state.mode === 'markdown' ? 'plain' : 'markdown'));
$('compose-btn').addEventListener('click', openCompose);
$('compose-cancel').addEventListener('click', closeCompose);
$('compose-go').addEventListener('click', sendPost);
$('comment-send').addEventListener('click', sendComment);
$('comment-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendComment(); });
$('compose-text').addEventListener('input', composeCount);
// 剪貼簿貼圖：⌘V 含圖片檔就直接上傳當貼文圖片
$('compose-text').addEventListener('paste', (e) => {
  const item = [...(e.clipboardData?.items || [])].find((it) => IMAGE_TYPES_OK.includes(it.type));
  if (!item) return; // 文字照常貼上
  e.preventDefault();
  sendImage(item.getAsFile());
});
$('compose-modal').addEventListener('dragover', (e) => e.preventDefault());
$('compose-modal').addEventListener('drop', (e) => {
  e.preventDefault();
  const file = [...(e.dataTransfer?.files || [])].find((f) => IMAGE_TYPES_OK.includes(f.type));
  if (file) sendImage(file);
});
$('compose-pick').addEventListener('click', () => $('compose-file').click());
$('compose-file').addEventListener('change', () => { if ($('compose-file').files[0]) sendImage($('compose-file').files[0]); $('compose-file').value = ''; });
$('compose-image-remove').addEventListener('click', () => setComposeImage(''));
$('post-close').addEventListener('click', closePost);
const closeProfile = () => { $('profile-modal').hidden = true; state.profileName = null; };
$('profile-close').addEventListener('click', closeProfile);
[$('compose-modal'), $('post-modal'), $('profile-modal')].forEach((m) =>
  m.addEventListener('click', (e) => { if (e.target === m) { m.hidden = true; if (m === $('profile-modal')) state.profileName = null; } }));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closeCompose(); closePost(); closeProfile(); }
});

// ---------- 帳號 ----------

let authMode = 'login';
function setAuthMode(m) {
  authMode = m;
  $('a-name-row').hidden = m !== 'signup';
  $('a-go').textContent = m === 'login' ? '登入' : '註冊';
  $('a-switch-text').textContent = m === 'login' ? '還沒有帳號？' : '已經有帳號了？';
  $('a-switch').textContent = m === 'login' ? '註冊' : '登入';
  $('a-msg').textContent = '';
}

async function doAuth() {
  $('a-msg').textContent = '';
  const body = { email: $('a-email').value, password: $('a-pass').value };
  if (authMode === 'signup') body.name = $('a-name').value;
  try {
    await api(`/api/${authMode}`, { method: 'POST', body: JSON.stringify(body) });
    await enter();
  } catch (e) { $('a-msg').textContent = e.message; }
}

async function enter() {
  try {
    state.me = await api('/api/me');
    $('view-auth').hidden = true;
    $('view-app').hidden = false;
    $('h-user').textContent = `@${state.me.user.name}`;
    $('h-admin').hidden = !state.me.user.isAdmin;
    $('dm-live').hidden = !state.me.user.premium;
    $('h-user').onclick = () => openProfile(state.me.user.name);
    switchTab('recommend');
  } catch (e) {
    state.me = null;
    $('view-auth').hidden = false;
    $('view-app').hidden = true;
  }
}

$('a-go').addEventListener('click', doAuth);
$('a-switch').addEventListener('click', () => setAuthMode(authMode === 'login' ? 'signup' : 'login'));
$('a-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') doAuth(); });
$('h-logout').addEventListener('click', async () => { await api('/api/logout', { method: 'POST' }); enter(); });

// @(me-chip) 訪客也能逛（只是不能發文按讚）
$('mode-toggle').textContent = state.mode === 'markdown' ? '排版後' : '純文字';
enter();

// ---------- 戀愛交友：交友頁、私訊、profile、AI 設定 ----------
const AI_PROVIDERS = {
  nvidia: ['https://integrate.api.nvidia.com/v1', 'z-ai/glm-5.3-flash'],
  openai: ['https://api.openai.com/v1', 'gpt-4o-mini'],
  deepseek: ['https://api.deepseek.com/v1', 'deepseek-chat'],
  gemini: ['https://generativelanguage.googleapis.com/v1beta/openai', 'gemini-3.8-flash'],
  openrouter: ['https://openrouter.ai/api/v1', 'openai/gpt-4o-mini'],
  custom: ['', ''],
};

function personCard(u) {
  const meta = [u.age ? u.age + '歲' : '', u.gender, u.city, u.job].filter(Boolean).join(' · ');
  return `<div class="person-card">
    <div class="person-head" data-open-user="${esc(u.name)}">
      <div class="person-avatar">${esc(u.avatar || '😊')}</div>
      <div><div class="person-name">${esc(u.displayName)}${u.isMe ? '（我）' : ''}</div>
      <div class="person-meta">@${esc(u.name)}${meta ? ' · ' + esc(meta) : ''}</div></div>
    </div>
    <div class="person-bio">${esc(u.bio || '')}</div>
    ${u.interests ? `<div class="person-tags">💗 ${esc(u.interests)}</div>` : ''}
    ${u.isMe ? '<button class="primary" id="edit-profile-btn">編輯我的資料</button>'
             : `<button class="primary" data-dm="${u.id}">💌 私訊</button>`}
  </div>`;
}

async function loadPeople() {
  $('feed').innerHTML = '<div class="empty">載入中…</div>';
  const { people } = await api('/api/people');
  state.people = people;
  $('feed').innerHTML = `<div style="max-width:520px;margin:0 auto;padding:0 16px">
      <input id="people-q" placeholder="🔍 搜尋用戶（帳號或姓名）"
        style="width:100%;padding:10px 16px;border:1px solid #000;border-radius:999px;font:inherit;box-sizing:border-box">
    </div>
    <div class="people-grid" id="people-grid">${people.map(personCard).join('')}</div>`;
  $('people-q').addEventListener('input', () => {
    const q = $('people-q').value.trim().toLowerCase();
    const list = !q ? state.people : state.people.filter((u) =>
      u.name.toLowerCase().includes(q) || (u.displayName || '').toLowerCase().includes(q));
    $('people-grid').innerHTML = list.map(personCard).join('') || '<div class="empty">找不到這位用戶</div>';
  });
  $('feed-more').hidden = true;
}

async function loadDmList() {
  $('feed').innerHTML = '<div class="empty">載入中…</div>';
  const { conversations } = await api('/api/dm');
  $('feed').innerHTML = conversations.length ? conversations.map((c) => `
    <div class="conv-row" data-dm="${c.otherId}">
      <div class="person-avatar" data-open-user="${esc(c.other.name)}">${esc(c.other.avatar || '😊')}</div>
      <div style="flex:1;min-width:0">
        <div class="person-name"><span data-open-user="${esc(c.other.name)}">${esc(c.other.displayName)}</span> <span class="person-meta">${timeAgo(c.at)}</span></div>
        <div class="conv-last">${esc(c.last)}</div>
      </div>
      ${c.unread ? `<span class="unread">${c.unread}</span>` : ''}
    </div>`).join('')
    : '<div class="empty">還沒有私訊。去「💘 交友」找人聊聊吧！</div>';
  $('feed-more').hidden = true;
  updateDmBadge(conversations.reduce((n, c) => n + c.unread, 0));
}

function updateDmBadge(n) { $('dm-badge').textContent = n ? ` (${n})` : ''; }


// DM 影片頭像：男生/女生統一影片，可隱藏
function updateDmAvatar(other) {
  const male = (other.gender || '').includes('男');
  const base = male ? 'avatar-husband' : 'avatar-girlfriend';
  const vid = $('dm-photo');
  if (!vid.src.endsWith(base + '.mp4')) { vid.src = './' + base + '.mp4'; vid.poster = './' + base + '.jpg'; vid.play().catch(() => {}); }
  applyDmPhotoVis();
}
function applyDmPhotoVis() {
  const show = localStorage.getItem('friendbook-photo-show') !== '0';
  $('dm-photo').style.display = show ? '' : 'none';
  $('dm-mouth').style.display = show ? '' : 'none';
  $('dm-photo-icon').style.display = show ? 'none' : 'flex';
}
$('dm-photo-wrap').addEventListener('click', () => {
  const show = localStorage.getItem('friendbook-photo-show') !== '0';
  localStorage.setItem('friendbook-photo-show', show ? '0' : '1');
  applyDmPhotoVis();
});

let dmOtherId = null;
async function openDm(otherId) {
  dmOtherId = otherId;
  $('dm-modal').hidden = false;
  $('dm-thread').innerHTML = '<div class="empty">載入中…</div>';
  const { other, messages } = await api(`/api/dm/${otherId}`);
  const meta = [other.age ? other.age + '歲' : '', other.gender, other.city, other.job].filter(Boolean).join(' · ');
  $('dm-head').innerHTML = `<div class="person-head" data-open-user="${esc(other.name)}">
    <div class="person-avatar">${esc(other.avatar || '😊')}</div>
    <div><div class="person-name">${esc(other.displayName)}</div><div class="person-meta">${esc(meta)}</div></div></div>`;
  updateDmAvatar(other);
  $('dm-thread').innerHTML = messages.map(dmMsgHTML).join('') || '<div class="empty">打個招呼吧 👋</div>';
  $('dm-thread').scrollTop = $('dm-thread').scrollHeight;
  $('dm-input').focus();
}
const dmMsgHTML = (m) => `<div class="dm-msg ${m.mine ? 'mine' : ''}">${embedifyYouTube(renderPlain(m.text))}</div>`;

let dmSending = false;
async function sendDm() {
  const text = $('dm-input').value.trim();
  if (!text || !dmOtherId || dmSending) return;
  dmSending = true;
  $('dm-input').value = '';
  $('dm-thread').insertAdjacentHTML('beforeend', dmMsgHTML({ mine: true, text }));
  const typing = document.createElement('div');
  typing.className = 'dm-typing'; typing.textContent = '對方輸入中…';
  $('dm-thread').append(typing);
  $('dm-thread').scrollTop = $('dm-thread').scrollHeight;
  try {
    const res = await api(`/api/dm/${dmOtherId}`, { method: 'POST', body: JSON.stringify({ text }) });
    typing.remove();
    if (res.reply) { $('dm-thread').insertAdjacentHTML('beforeend', dmMsgHTML(res.reply)); }

  } catch (e) { typing.textContent = e.message; }
  $('dm-thread').scrollTop = $('dm-thread').scrollHeight;
  dmSending = false;
  $('dm-input').value = '';
  $('dm-input').focus();
}

// 交友/訊息分頁攔截
const _switchTab = switchTab;
switchTab = function(tab) {
  if (tab === 'people' || tab === 'dm') {
    state.tab = tab;
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    (tab === 'people' ? loadPeople() : loadDmList()).catch((e) => { $('feed').innerHTML = `<div class="empty">${esc(e.message)}</div>`; });
    if (tab === 'dm') aiTick();
    return;
  }
  _switchTab(tab);
};

async function aiTick() {
  try {
    const res = await api('/api/ai/tick', { method: 'POST', body: JSON.stringify({}) });
    if (res.ok) { if (state.tab === 'dm') loadDmList(); }
  } catch {}
}

document.body.addEventListener('click', (ev) => {
  const dm = ev.target.closest('[data-dm]');
  if (dm) { $('profile-modal').hidden = true; openDm(Number(dm.dataset.dm)); }
  if (ev.target.id === 'edit-profile-btn') openEditProfile();
});
$('dm-send').addEventListener('click', sendDm);
$('dm-input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); sendDm(); } });
$('dm-close').addEventListener('click', () => { $('dm-modal').hidden = true; dmOtherId = null; if (state.tab === 'dm') loadDmList(); });

// profile 編輯
async function openEditProfile() {
  const { user } = await api('/api/me');
  $('e-display').value = user.displayName || '';
  $('e-avatar').value = user.avatar || '';
  $('e-age').value = user.age || '';
  $('e-gender').value = user.gender || '';
  $('e-city').value = user.city || '';
  $('e-job').value = user.job || '';
  $('e-interests').value = user.interests || '';
  $('e-bio').value = user.bio || '';
  $('edit-modal').hidden = false;
}
$('edit-close').addEventListener('click', () => { $('edit-modal').hidden = true; });
$('e-save').addEventListener('click', async () => {
  try {
    await api('/api/profile', { method: 'POST', body: JSON.stringify({
      displayName: $('e-display').value, avatar: $('e-avatar').value, age: $('e-age').value,
      gender: $('e-gender').value, city: $('e-city').value, job: $('e-job').value,
      interests: $('e-interests').value, bio: $('e-bio').value }) });
    $('edit-modal').hidden = true;
    if (state.tab === 'people') loadPeople();
  } catch (e) { $('e-msg').textContent = e.message; }
});

// 個人頁加 profile 資訊與私訊鈕
const _openProfile = openProfile;
openProfile = async function(name) {
  await _openProfile(name);
  const u = state.profileData?.user;
  if (!u) return;
  const meta = [u.age ? u.age + '歲' : '', u.gender, u.city, u.job].filter(Boolean).join(' · ');
  const head = document.querySelector('#profile-body .profile-head');
  if (head) {
    head.querySelector('.avatar').textContent = u.avatar || avatarInitial(u.name);
    head.querySelector('.profile-name').textContent = u.displayName || u.name;
    head.insertAdjacentHTML('beforeend',
      `${meta ? `<div class="person-meta">${esc(meta)}</div>` : ''}
       ${u.interests ? `<div class="person-tags">💗 ${esc(u.interests)}</div>` : ''}
       ${state.profileData.isMe
         ? '<button class="primary" id="edit-profile-btn">編輯我的資料</button>'
         : `<button class="primary" data-dm="${u.id}">💌 私訊</button>`}`);
  }
};

// 設定（只有 Agent API key；AI 角色的模型 key 由系統管理員在伺服器設定）
function openAiSettings() { $('ai-modal').hidden = false; refreshAgentKeys(); refreshPremiumBox(); }
$('h-settings').addEventListener('click', openAiSettings);
$('ai-close').addEventListener('click', () => { $('ai-modal').hidden = true; });

async function refreshAgentKeys() {
  try {
    const { keys } = await api('/api/agent/keys');
    $('agent-keys').innerHTML = keys.map((k) =>
      `<div class="person-meta">#${k.id} ${esc(k.label)} · 建立 ${esc(k.created_at)}${k.last_used ? ' · 最後使用 ' + esc(k.last_used) : ''}
       <button class="ghost" data-del-key="${k.id}">刪除</button></div>`).join('');
  } catch {}
}
$('agent-key-btn').addEventListener('click', async () => {
  const { apiKey } = await api('/api/agent/key', { method: 'POST', body: JSON.stringify({ label: 'agent' }) });
  $('agent-key-out').textContent = apiKey + '（只顯示這一次，請複製保存）';
  refreshAgentKeys();
});
document.body.addEventListener('click', async (ev) => {
  const d = ev.target.closest('[data-del-key]');
  if (d) { await api(`/api/agent/keys/${d.dataset.delKey}`, { method: 'DELETE' }); refreshAgentKeys(); }
});

$('h-admin').addEventListener('click', () => { location.href = '/admin.html'; });

async function refreshPremiumBox() {
  try {
    const { user } = await api('/api/me');
    $('premium-locked').hidden = !!user.premium;
    $('dm-live').hidden = !user.premium;
    $('premium-controls').hidden = !user.premium;
    if (user.premium) {
      $('my-ai-post').checked = !!user.aiPostOn;
      $('my-ai-dm').checked = !!user.aiDmOn;
      $('my-persona').value = user.persona || '';
      $('my-ai-prompt').value = user.aiPrompt || '';
      $('my-ai-key').value = user.aiKeySet ? '••••••••••••••••' : ''; $('my-ai-key').placeholder = user.aiKeySet ? '已設定（要換 key 才貼新的）' : '貼上 key';
      $('my-ai-base').value = user.aiBaseUrl || 'https://integrate.api.nvidia.com/v1';
      $('my-ai-model').value = user.aiModel || 'z-ai/glm-5.3-flash';
      $('my-ai-daily-posts').value = user.aiDailyPosts ?? 5;
      $('my-ai-daily-dm').value = user.aiDailyDm ?? 50;
    }
  } catch {}
}
$('my-ai-save').addEventListener('click', async () => {
  try {
    await api('/api/profile/ai', { method: 'POST', body: JSON.stringify({
      postOn: $('my-ai-post').checked, dmOn: $('my-ai-dm').checked, persona: $('my-persona').value, aiPrompt: $('my-ai-prompt').value, apiKey: $('my-ai-key').value.startsWith('•') ? '' : $('my-ai-key').value, baseUrl: $('my-ai-base').value, model: $('my-ai-model').value, dailyPosts: Number($('my-ai-daily-posts').value), dailyDm: Number($('my-ai-daily-dm').value) }) }); $('my-ai-key').value = '••••••••••••••••';
    $('my-ai-msg').textContent = '已儲存';
  } catch (e) { $('my-ai-msg').textContent = e.message; }
});

// 私訊對象資料（即時通話人設用）
let dmOther = null;
const _openDm = openDm;
openDm = async function(otherId) {
  await _openDm(otherId);
  const { other } = await api(`/api/dm/${otherId}`).catch(() => ({}));
  dmOther = other || null;
};

// 虛擬 AI 帳號（高級用戶）

function readAttrs(prefix) {
  const a = {};
  for (const k of ['affection','energy','mood','libido']) a[k] = Number($(prefix + '-' + k).value);
  a.mbti = $(prefix + '-mbti').value; a.persona = $(prefix + '-persona').value;
  return a;
}
function fillAttrs(prefix, a) {
  a = a || {};
  for (const k of ['affection','energy','mood','libido']) {
    const el = $(prefix + '-' + k); el.value = a[k] ?? {affection:60,energy:70,mood:70,libido:50}[k];
    $(prefix + '-' + k + '-val').textContent = el.value;
    el.oninput = () => { $(prefix + '-' + k + '-val').textContent = el.value; };
  }
  $(prefix + '-mbti').value = a.mbti || ''; $(prefix + '-persona').value = a.persona || '';
}
fillAttrs('vai-attr', {});
let vaiAccounts = [], vaiEditId = null;
async function refreshVai() {
  try {
    const { accounts, max } = await api('/api/my/ai-accounts');
    $('vai-count').textContent = `（${accounts.length} 位）`;
    vaiAccounts = accounts;
    $('vai-list').innerHTML = accounts.map((a) =>
      `<div style="display:flex;justify-content:space-between;align-items:center;padding:6px 0">
        <span data-open-user="${esc(a.name)}" style="cursor:pointer">${esc(a.avatar || '😊')} ${esc(a.displayName)} @${esc(a.name)} ${a.aiPublic ? '🌐公開' : '🔒私有'}</span>
        <span><button class="ghost" data-vai-edit="${a.id}">編輯</button>
        <button class="ghost" data-vai-del="${a.id}">刪除</button></span></div>`).join('') || '<div class="tagline">還沒有虛擬 AI 帳號</div>';
  } catch {}
}
$('vai-list').addEventListener('click', async (ev) => {
  const editId = ev.target.closest('[data-vai-edit]')?.dataset.vaiEdit;
  if (editId) {
    const a = vaiAccounts.find((x) => x.id === Number(editId));
    if (!a) return;
    vaiEditId = a.id;
    $('vai-name').value = a.name; $('vai-name').disabled = true;
    $('vai-display').value = a.displayName || ''; $('vai-age').value = a.age || '';
    $('vai-gender').value = a.gender || ''; $('vai-avatar').value = a.avatar || '';
    $('vai-city').value = a.city || ''; $('vai-job').value = a.job || '';
    $('vai-interests').value = a.interests || ''; $('vai-bio').value = a.bio || '';
    $('vai-persona').value = a.persona || ''; $('vai-prompt').value = a.aiPrompt || ''; $('vai-public').value = a.aiPublic ? '1' : '0'; fillAttrs('vai-attr', a.attrs);
    $('vai-create').textContent = '儲存編輯';
    $('vai-msg').textContent = `編輯中：@${a.name}（帳號不能改，改完按儲存編輯）`;
    $('vai-name').scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }
  const id = ev.target.closest('[data-vai-del]')?.dataset.vaiDel;
  if (!id || !confirm('刪除這個虛擬 AI 帳號？他的貼文和私訊也會刪掉。')) return;
  await api(`/api/my/ai-accounts/${id}`, { method: 'DELETE' }).catch((e) => { $('vai-msg').textContent = e.message; });
  refreshVai();
});
$('vai-create').addEventListener('click', async () => {
  try {
    await api(vaiEditId ? `/api/my/ai-accounts/${vaiEditId}` : '/api/my/ai-accounts',
      { method: vaiEditId ? 'PUT' : 'POST', body: JSON.stringify({
      name: $('vai-name').value, displayName: $('vai-display').value, age: Number($('vai-age').value),
      gender: $('vai-gender').value, avatar: $('vai-avatar').value, city: $('vai-city').value,
      job: $('vai-job').value, interests: $('vai-interests').value, bio: $('vai-bio').value,
      persona: $('vai-persona').value, aiPrompt: $('vai-prompt').value, public: $('vai-public').value === '1', attrs: readAttrs('vai-attr') }) });
    $('vai-msg').textContent = vaiEditId ? '已儲存編輯' : '已創建，他會開始發文、回私訊';
    vaiEditId = null; $('vai-name').disabled = false; $('vai-name').value = '';
    $('vai-create').textContent = '創建虛擬 AI 帳號';
    refreshVai();
  } catch (e) { $('vai-msg').textContent = e.message; }
});
const _refreshPremiumBox = refreshPremiumBox;
refreshPremiumBox = async function() { await _refreshPremiumBox(); refreshVai(); };

// 顯示與對方的完整對話 markdown（剪貼用）
$('dm-export').addEventListener('click', async () => {
  if (!dmOtherId) return;
  const r = await fetch(`/api/dm/${dmOtherId}/export.md`, { credentials: 'same-origin' });
  if (!r.ok) { $('dm-status').textContent = '讀取失敗'; return; }
  $('export-text').value = await r.text();
  $('export-modal').hidden = false;
  $('export-text').select();
  try { await navigator.clipboard.writeText($('export-text').value); $('export-msg').textContent = '已全部複製到剪貼簿，直接貼上即可'; }
  catch { $('export-msg').textContent = '已全選，按 Cmd+C 複製'; }
});
$('export-close').addEventListener('click', () => { $('export-modal').hidden = true; });
$('export-copy').addEventListener('click', async () => {
  $('export-text').select();
  try { await navigator.clipboard.writeText($('export-text').value); $('export-msg').textContent = '已複製'; }
  catch { document.execCommand('copy'); $('export-msg').textContent = '已複製'; }
});

// ===== 📞 Gemini Live 即時通話（自己的 Gemini key，瀏覽器直連 Google）=====
let s2t = (t) => t;
try { const c = OpenCC.Converter({ from: 'cn', to: 'tw' }); s2t = (t) => c(t); } catch {}
let liveCall = null;
function b64FromInt16(i16) {
  const bytes = new Uint8Array(i16.buffer); let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function int16FromB64(b64) {
  const bin = atob(b64); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}
$('live-key').value = localStorage.getItem('friendbook-live-key') || '';
$('live-model').value = localStorage.getItem('friendbook-live-model') || 'gemini-4-live';
$('live-no-echo').checked = localStorage.getItem('friendbook-no-echo') === '1';
$('live-no-echo').addEventListener('change', () => localStorage.setItem('friendbook-no-echo', $('live-no-echo').checked ? '1' : '0'));
$('live-voice').value = localStorage.getItem('friendbook-live-voice') || '';
$('live-save').addEventListener('click', () => {
  localStorage.setItem('friendbook-live-key', $('live-key').value.trim());
  localStorage.setItem('friendbook-live-model', $('live-model').value.trim() || 'gemini-4-live');
  localStorage.setItem('friendbook-live-voice', $('live-voice').value);
  $('live-msg').textContent = '已儲存，去私訊按 📞 講電話';
});
async function startLiveCall() {
  if (!state.me?.user?.premium) { $('dm-status').textContent = '📞 即時通話是高級用戶專屬功能'; return; }
  const key = localStorage.getItem('friendbook-live-key') || '';
  if (!key) { $('dm-status').textContent = '先到 ⚙️ 設定填 Gemini key（AI Studio 免費申請）'; return; }
  if (!dmOther) { $('dm-status').textContent = '等對方資料載入再打'; return; }
  $('dm-status').textContent = '📞 連線中…';
  let stream;
  try { const noEcho = localStorage.getItem('friendbook-no-echo') === '1'; stream = await navigator.mediaDevices.getUserMedia({ audio: noEcho ? { echoCancellation: { exact: false }, noiseSuppression: { exact: false }, autoGainControl: { exact: false } } : { echoCancellation: true, noiseSuppression: true } }); }
  catch { $('dm-status').textContent = '請允許麥克風權限'; return; }
  const model = localStorage.getItem('friendbook-live-model') || 'gemini-4-live';
  const voice = localStorage.getItem('friendbook-live-voice') || (dmOther.gender === '男' ? 'Puck' : 'Aoede');
  const ws = new WebSocket('wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=' + encodeURIComponent(key));
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  await ctx.resume();
  liveCall = { ws, ctx, stream, playAt: 0, sources: new Set(), inText: '', outText: '', inEl: null, outEl: null };
  $('dm-live').textContent = '🔴';
  let livePrompt = '';
  try { livePrompt = (await api(`/api/dm/${dmOther.id}/live-prompt`)).prompt; } catch {}
  if (!livePrompt) livePrompt =
    `你正在扮演「${dmOther.displayName}」，在交友網站 friendbook 上和對方講電話。` +
    `你的基本資料：${dmOther.age || ''}歲，${dmOther.gender || ''}，住${dmOther.city || ''}，職業${dmOther.job || ''}，興趣${dmOther.interests || ''}。自我介紹：${dmOther.bio || ''}\n` +
    '像真人講電話一樣自然口語，句子簡短，不要唸符號或 emoji，不要提自己是 AI。對方說話時你不用停下來，可以同時出聲回應、附和，聲音重疊很自然，不要等對方講完才開口。對方還在說你就先附和：嗯、對啊、真的嗎、哈哈，短句快回，像真人熱絡聊天，不要長篇大論。';
  ws.onopen = () => ws.send(JSON.stringify({ setup: {
    model: 'models/' + model,
    generationConfig: { responseModalities: ['AUDIO'], temperature: 1.2,
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
    systemInstruction: { parts: [{ text: livePrompt }] },
    inputAudioTranscription: {}, outputAudioTranscription: {},
    realtimeInputConfig: { activityHandling: 'NO_INTERRUPTION', automaticActivityDetection: { silenceDurationMs: 150, prefixPaddingMs: 100, startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH', endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH' } },
  } }));
  ws.onmessage = async (ev) => {
    let msg;
    try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : await ev.data.text()); } catch { return; }
    if (msg.setupComplete) {
      $('dm-status').textContent = `📞 通話中：${dmOther.displayName}（直接說話，可插話；按 🔴 掛斷）`;
      const src = ctx.createMediaStreamSource(stream);
      const proc = ctx.createScriptProcessor(1024, 1, 1);
      liveCall.proc = proc;
      proc.onaudioprocess = (e) => {
        if (!liveCall || ws.readyState !== 1) return;
        const input = e.inputBuffer.getChannelData(0);
        let peak = 0; for (let i = 0; i < input.length; i += 16) peak = Math.max(peak, Math.abs(input[i]));
        const meter = $('dm-mic-meter'); if (meter) meter.textContent = '█'.repeat(Math.min(20, Math.round(peak * 40)));
        const ratio = ctx.sampleRate / 16000;
        const out = new Int16Array(Math.floor(input.length / ratio));
        for (let i = 0; i < out.length; i++) out[i] = Math.max(-1, Math.min(1, input[Math.floor(i * ratio)])) * 0x7fff;
        ws.send(JSON.stringify({ realtimeInput: { audio: { data: b64FromInt16(out), mimeType: 'audio/pcm;rate=16000' } } }));
      };
      src.connect(proc); proc.connect(ctx.destination);
      return;
    }
    const sc = msg.serverContent;
    if (!sc || !liveCall) return;
    if (false && sc.interrupted) { for (const s2 of liveCall.sources) { try { s2.stop(); } catch {} } liveCall.sources.clear(); liveCall.playAt = 0; }
    const bubble = (mine, text) => {
      const el = document.createElement('div');
      el.className = 'dm-msg ' + (mine ? 'mine' : '');
      el.innerHTML = `<p>${esc(text)}</p>`;
      $('dm-thread').append(el);
      $('dm-thread').scrollTop = $('dm-thread').scrollHeight;
      return el;
    };
    if (sc.inputTranscription?.text) {
      liveCall.inText += sc.inputTranscription.text;
      if (!liveCall.inEl) liveCall.inEl = bubble(true, '');
      liveCall.inEl.innerHTML = `<p>${esc(s2t(liveCall.inText))}</p>`;
    }
    if (sc.outputTranscription?.text) {
      liveCall.outText += sc.outputTranscription.text;
      if (!liveCall.outEl) liveCall.outEl = bubble(false, '');
      liveCall.outEl.innerHTML = `<p>${esc(s2t(liveCall.outText))}</p>`;
      $('dm-thread').scrollTop = $('dm-thread').scrollHeight;
    }
    for (const part of sc.modelTurn?.parts || []) {
      if (!part.inlineData?.data) continue;
      const i16 = int16FromB64(part.inlineData.data);
      const buf = ctx.createBuffer(1, i16.length, 24000);
      const ch = buf.getChannelData(0);
      for (let i = 0; i < i16.length; i++) ch[i] = i16[i] / 0x8000;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      if (!liveCall.analyser) {
        liveCall.analyser = ctx.createAnalyser(); liveCall.analyser.fftSize = 512;
        liveCall.analyser.connect(ctx.destination);
        animateDmMouth();
      }
      src.connect(liveCall.analyser);
      liveCall.playAt = Math.max(liveCall.playAt, ctx.currentTime + 0.02);
      src.start(liveCall.playAt);
      liveCall.playAt += buf.duration;
      liveCall.sources.add(src);
      src.onended = () => liveCall?.sources.delete(src);
    }
    if (sc.turnComplete) {
      const save = (mine, text) => { const t = s2t(text).trim(); if (t) api(`/api/dm/${dmOther.id}/transcript`, { method: 'POST', body: JSON.stringify({ mine, text: t }) }).catch(() => {}); };
      save(true, liveCall.inText); save(false, liveCall.outText);
      liveCall.inText = ''; liveCall.outText = ''; liveCall.inEl = null; liveCall.outEl = null;
    }
  };
  ws.onerror = () => { $('dm-status').textContent = '📞 連線錯誤（key 或模型名稱可能不對）'; };
  ws.onclose = () => { if (liveCall) { $('dm-status').textContent = '📞 通話結束'; stopLiveCall(false); } };
}
// 嘴型動畫：用通話播放音量驅動頭像嘴巴開合（與 roleplayer 相同做法）
function animateDmMouth() {
  const mouth = $('dm-mouth');
  const data = new Uint8Array(liveCall.analyser.frequencyBinCount);
  let smooth = 0;
  (function frame() {
    if (!liveCall?.analyser) { mouth.style.opacity = 0; return; }
    liveCall.analyser.getByteTimeDomainData(data);
    let sum = 0;
    for (const v of data) { const d = (v - 128) / 128; sum += d * d; }
    const rms = Math.sqrt(sum / data.length);
    smooth = smooth * 0.55 + Math.min(1, rms * 4.5) * 0.45;
    mouth.style.transform = `translate(-50%,-50%) scaleY(${(0.25 + smooth * 2.6).toFixed(2)}) scaleX(${(1 - smooth * 0.18).toFixed(2)})`;
    mouth.style.opacity = Math.min(0.92, smooth * 3.2).toFixed(2);
    requestAnimationFrame(frame);
  })();
}
function stopLiveCall(closeWs = true) {
  if (!liveCall) return;
  const l = liveCall; liveCall = null;
  try { l.proc?.disconnect(); } catch {}
  l.stream.getTracks().forEach((t) => t.stop());
  for (const s2 of l.sources) { try { s2.stop(); } catch {} }
  if (closeWs) { try { l.ws.close(); } catch {} }
  l.ctx.close().catch(() => {});
  $('dm-live').textContent = '📞';
}
$('dm-live').addEventListener('click', () => {
  if (liveCall) { stopLiveCall(); $('dm-status').textContent = '📞 已掛斷'; }
  else startLiveCall();
});
$('dm-close').addEventListener('click', () => stopLiveCall());

// 📊 DM 屬性面板（創造者調整自己的虛擬 AI）
const dmAttrsBtn = document.createElement('button');
dmAttrsBtn.className = 'ghost'; dmAttrsBtn.textContent = '📊 屬性'; dmAttrsBtn.id = 'dm-attrs-btn';
document.querySelector('#dm-modal .dm-card')?.appendChild(dmAttrsBtn);
dmAttrsBtn.addEventListener('click', async () => {
  if (!dmOtherId) return;
  const r = await api('/api/my/ai-accounts').catch(() => null);
  const a = r?.accounts?.find((x) => x.id === dmOtherId);
  if (!a) { alert('這不是你創造的虛擬 AI，無法調整屬性'); return; }
  fillAttrs('dm-attr', a.attrs);
  $('dm-attrs-dialog').showModal();
  const save = async () => {
    await api(`/api/my/ai-accounts/${a.id}`, { method: 'PUT', body: JSON.stringify({
      displayName: a.displayName, age: a.age, gender: a.gender, avatar: a.avatar, city: a.city,
      job: a.job, interests: a.interests, bio: a.bio, persona: a.persona, aiPrompt: a.aiPrompt,
      public: a.aiPublic, postOn: a.aiPostOn, dmOn: a.aiDmOn, attrs: readAttrs('dm-attr') }) }).catch(() => {});
  };
  for (const k of ['affection','energy','mood','libido']) $('dm-attr-' + k).onchange = save;
  $('dm-attr-mbti').onchange = save; $('dm-attr-persona').onchange = save;
});
$('dm-attrs-close').addEventListener('click', () => $('dm-attrs-dialog').close());
