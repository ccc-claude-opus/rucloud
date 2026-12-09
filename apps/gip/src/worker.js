// gip 的 Cloudflare Worker（同一份程式碼可 wrangler deploy 到 Cloudflare，也可 rucloud deploy）：
//   GET /api/ecosystems             支援的語言與各自的安裝方式
//   GET /api/search?q=&eco=&limit=  搜尋；eco = lean | cpp | rust | npm | pip | all（預設 all）
//   GET /api/top?eco=lean|cpp       gip 自己的索引（依星數排序的前 100 名）
//   GET /api/pkg/:eco/:name         單一套件的詳細資料與安裝方式
//   其他                             靜態檔案（public/，由 Assets 提供）
// Lean 與 C/C++ 的索引存在 D1（資料來自 public/data/*.json，第一次請求時灌入，版本變了就重灌）；
// Rust / npm / pip 已有完整的套件管理器，直接轉接 crates.io、npm registry、PyPI 的官方 API。

const ECOSYSTEMS = [
  { id: 'lean', label: 'Lean', tool: 'lake', manifest: 'lakefile.toml', source: 'gip 索引（Reservoir + GitHub）' },
  { id: 'cpp', label: 'C/C++', tool: 'conan / CMake', manifest: 'conanfile.txt', source: 'gip 索引（GitHub + ConanCenter）' },
  { id: 'rust', label: 'Rust', tool: 'cargo', manifest: 'Cargo.toml', source: 'crates.io' },
  { id: 'npm', label: 'npm', tool: 'npm', manifest: 'package.json', source: 'registry.npmjs.org' },
  { id: 'pip', label: 'Python', tool: 'pip', manifest: 'requirements.txt', source: 'pypi.org' },
];
const INDEXED = ['lean', 'cpp'];
const UA = 'gip (https://gip.rucloud.cc)';

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' },
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);
    if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405);
    try {
      if (path === '/api/ecosystems') return json(ECOSYSTEMS);
      await ensureData(env);
      if (path === '/api/search') {
        const q = (url.searchParams.get('q') || '').trim();
        const eco = url.searchParams.get('eco') || 'all';
        const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '20', 10) || 20, 1), 100);
        if (!q) return json({ error: '缺少 q' }, 400);
        const ecos = eco === 'all' ? ECOSYSTEMS.map((e) => e.id) : [eco];
        if (ecos.some((e) => !ECOSYSTEMS.find((x) => x.id === e))) return json({ error: `不支援的 eco：${eco}` }, 400);
        const parts = await Promise.all(ecos.map((e) => search(env, e, q, limit).catch((err) => ({ eco: e, error: String(err.message || err), results: [] }))));
        return json({ q, results: parts });
      }
      if (path === '/api/top') {
        const eco = url.searchParams.get('eco') || 'lean';
        if (!INDEXED.includes(eco)) return json({ error: 'top 只有 lean 與 cpp' }, 400);
        const { results } = await env.DB.prepare('SELECT data FROM packages WHERE eco = ? ORDER BY stars DESC').bind(eco).all();
        return json({ eco, results: results.map((r) => JSON.parse(r.data)) });
      }
      const m = path.match(/^\/api\/pkg\/([a-z]+)\/(.+)$/);
      if (m) {
        const pkg = await info(env, m[1], decodeURIComponent(m[2]));
        return pkg ? json(pkg) : json({ error: '找不到套件' }, 404);
      }
      return json({ error: 'not found' }, 404);
    } catch (err) {
      return json({ error: String(err.message || err) }, 500);
    }
  },
};

// ---------------------------------------------------------------- D1 索引

let loaded = null; // 這個 isolate 已確認過的資料版本

async function ensureData(env) {
  if (loaded) return;
  const db = env.DB;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS packages (eco TEXT NOT NULL, name TEXT NOT NULL, repo TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '', stars INTEGER NOT NULL DEFAULT 0, topics TEXT NOT NULL DEFAULT '',
      data TEXT NOT NULL, PRIMARY KEY (eco, name))`),
    db.prepare('CREATE INDEX IF NOT EXISTS packages_stars ON packages (eco, stars DESC)'),
    db.prepare('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'),
  ]);
  for (const eco of INDEXED) {
    const res = await env.ASSETS.fetch(new Request(`https://assets.local/data/${eco}.json`));
    if (!res.ok) continue;
    const doc = await res.json();
    const row = await db.prepare('SELECT value FROM meta WHERE key = ?').bind(`generated:${eco}`).first();
    if (row && row.value === doc.generated) continue;
    const stmts = [db.prepare('DELETE FROM packages WHERE eco = ?').bind(eco)];
    for (const p of doc.packages) {
      stmts.push(db.prepare('INSERT OR REPLACE INTO packages (eco, name, repo, description, stars, topics, data) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(eco, p.name, p.repo, p.description || '', p.stars || 0, (p.topics || []).join(' '), JSON.stringify(p)));
    }
    stmts.push(db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').bind(`generated:${eco}`, doc.generated));
    await db.batch(stmts);
  }
  loaded = true;
}

async function searchIndex(env, eco, q, limit) {
  const like = `%${q.toLowerCase().replace(/[%_\\]/g, (c) => '\\' + c)}%`;
  const { results } = await env.DB.prepare(
    `SELECT data, (CASE WHEN lower(name) = ?2 THEN 3 WHEN lower(name) LIKE ?3 ESCAPE '\\' THEN 2
                        WHEN lower(repo) LIKE ?3 ESCAPE '\\' THEN 1 ELSE 0 END) AS rank
     FROM packages WHERE eco = ?1 AND (lower(name) LIKE ?3 ESCAPE '\\' OR lower(repo) LIKE ?3 ESCAPE '\\'
       OR lower(description) LIKE ?3 ESCAPE '\\' OR lower(topics) LIKE ?3 ESCAPE '\\')
     ORDER BY rank DESC, stars DESC LIMIT ?4`,
  ).bind(eco, q.toLowerCase(), like, limit).all();
  return results.map((r) => withInstall(JSON.parse(r.data)));
}

// ---------------------------------------------------------------- 官方 registry

async function getJson(url) {
  const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${new URL(url).host} 回應 ${res.status}`);
  return res.json();
}

async function search(env, eco, q, limit) {
  let results;
  if (INDEXED.includes(eco)) {
    results = await searchIndex(env, eco, q, limit);
  } else if (eco === 'rust') {
    const d = await getJson(`https://crates.io/api/v1/crates?q=${encodeURIComponent(q)}&per_page=${limit}`);
    results = (d?.crates || []).map(crate);
  } else if (eco === 'npm') {
    const d = await getJson(`https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(q)}&size=${limit}`);
    results = (d?.objects || []).map((o) => npmPkg(o.package, o.downloads));
  } else if (eco === 'pip') {
    // PyPI 沒有搜尋 API：查完全同名的套件（名稱正規化：大小寫、- _ . 視為相同）
    const d = await getJson(`https://pypi.org/pypi/${encodeURIComponent(q.replace(/[-_.]+/g, '-'))}/json`);
    results = d ? [pypi(d)] : [];
  }
  return { eco, results };
}

const crate = (c) => withInstall({
  eco: 'rust', name: c.name, description: c.description || '', version: c.max_stable_version || c.max_version || c.newest_version,
  downloads: c.downloads, homepage: c.homepage || c.documentation || '', repository: c.repository || '',
  url: `https://crates.io/crates/${c.name}`,
});

const npmPkg = (p, downloads) => withInstall({
  eco: 'npm', name: p.name, description: p.description || '', version: p.version,
  downloads: downloads?.monthly, homepage: p.links?.homepage || '', repository: p.links?.repository || '',
  url: `https://www.npmjs.com/package/${p.name}`,
});

const pypi = (d) => withInstall({
  eco: 'pip', name: d.info.name, description: d.info.summary || '', version: d.info.version,
  homepage: d.info.home_page || d.info.project_urls?.Homepage || '', repository: d.info.project_urls?.Source || '',
  license: d.info.license_expression || (d.info.license && d.info.license.length < 40 ? d.info.license : '') || '',
  url: d.info.package_url || `https://pypi.org/project/${d.info.name}/`,
});

async function info(env, eco, name) {
  if (INDEXED.includes(eco)) {
    let row = await env.DB.prepare('SELECT data FROM packages WHERE eco = ? AND (lower(name) = lower(?) OR lower(repo) = lower(?))')
      .bind(eco, name, name).first();
    if (row) return withInstall(JSON.parse(row.data));
    if (eco === 'lean' && name.includes('/')) return reservoir(name);
    return null;
  }
  if (eco === 'rust') {
    const d = await getJson(`https://crates.io/api/v1/crates/${encodeURIComponent(name)}`);
    return d && crate(d.crate);
  }
  if (eco === 'npm') {
    const d = await getJson(`https://registry.npmjs.org/${name.replace('/', '%2F')}/latest`);
    return d && npmPkg({ ...d, links: { homepage: d.homepage, repository: d.repository?.url } });
  }
  if (eco === 'pip') {
    const d = await getJson(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`);
    return d && pypi(d);
  }
  return null;
}

// 不在 gip 索引裡的 Lean 套件：查 Reservoir（owner/name）
async function reservoir(full) {
  const d = await getJson(`https://reservoir.lean-lang.org/api/v1/packages/${full.split('/').map(encodeURIComponent).join('/')}`);
  if (!d) return null;
  const src = (d.sources || []).find((s) => s.type === 'git') || {};
  return withInstall({
    eco: 'lean', name: d.name, repo: src.fullName || d.fullName, description: d.description || '', stars: d.stars || 0,
    license: d.license || '', homepage: d.homepage || '', topics: d.keywords || [], branch: src.defaultBranch || 'main',
    reservoir: true, install: { lake: d.name, scope: d.owner, git: src.gitUrl, rev: src.defaultBranch || 'main' },
  });
}

// ---------------------------------------------------------------- 安裝方式

function withInstall(p) {
  const i = p.install || {};
  let cmd = `gip install ${p.eco}:${p.name}`;
  let snippet = '';
  let file = '';
  if (p.eco === 'lean') {
    file = 'lakefile.toml';
    snippet = i.scope
      ? `[[require]]\nname = "${i.lake}"\nscope = "${i.scope}"`
      : `[[require]]\nname = "${i.lake}"\ngit = "${i.git}"\nrev = "${i.rev}"`;
  } else if (p.eco === 'cpp') {
    if (i.conan) {
      file = 'conanfile.txt';
      snippet = `[requires]\n${i.conan}\n\n[generators]\nCMakeDeps\nCMakeToolchain`;
    } else {
      file = 'cmake/gip-deps.cmake';
      const id = p.name.replace(/[^A-Za-z0-9_]/g, '_');
      snippet = `include(FetchContent)\nFetchContent_Declare(${id}\n  GIT_REPOSITORY ${i.git}\n  GIT_TAG ${i.tag}\n  GIT_SHALLOW TRUE)\nFetchContent_MakeAvailable(${id})`;
    }
  } else if (p.eco === 'rust') {
    file = 'Cargo.toml';
    snippet = `cargo add ${p.name}`;
  } else if (p.eco === 'npm') {
    file = 'package.json';
    snippet = `npm install ${p.name}`;
  } else if (p.eco === 'pip') {
    file = 'requirements.txt';
    snippet = `pip install ${p.name}`;
  }
  return { ...p, gip: cmd, manifest: file, snippet };
}
