// gip 網站 API 測試：先在另一個終端機跑起網站，再執行
//   node --test test/*.test.mjs
// GIP_URL 預設 http://localhost:8787；設 GIP_OFFLINE=1 可跳過需要連外網的 Rust / npm / pip 測試。
import test from 'node:test';
import assert from 'node:assert/strict';

const BASE = (process.env.GIP_URL || 'http://localhost:8787').replace(/\/$/, '');
const online = !process.env.GIP_OFFLINE;
const get = async (path) => {
  const res = await fetch(BASE + path);
  return { status: res.status, body: await res.json() };
};

test('ecosystems 列出五種語言', async () => {
  const { status, body } = await get('/api/ecosystems');
  assert.equal(status, 200);
  assert.deepEqual(body.map((e) => e.id), ['lean', 'cpp', 'rust', 'npm', 'pip']);
});

test('top：Lean 與 C/C++ 索引各約 100 個、依星數排序', async () => {
  for (const eco of ['lean', 'cpp']) {
    const { status, body } = await get(`/api/top?eco=${eco}`);
    assert.equal(status, 200);
    assert.ok(body.results.length >= 90, `${eco} 只有 ${body.results.length} 個`);
    const stars = body.results.map((p) => p.stars);
    // extra 收錄的（星數少）排在最後，前 90 個一定遞減
    assert.deepEqual(stars.slice(0, 90), [...stars.slice(0, 90)].sort((a, b) => b - a));
  }
  assert.equal((await get('/api/top?eco=rust')).status, 400);
});

test('search lean：mathlib 名稱完全相符排第一', async () => {
  const { body } = await get('/api/search?q=mathlib&eco=lean');
  const r = body.results[0];
  assert.equal(r.eco, 'lean');
  assert.equal(r.results[0].name, 'mathlib');
  assert.equal(r.results[0].gip, 'gip install lean:mathlib');
  assert.match(r.results[0].snippet, /scope = "leanprover-community"/);
});

test('pkg lean：Reservoir 沒收錄的 leanai 用 git 位址', async () => {
  const { status, body } = await get('/api/pkg/lean/leanai');
  assert.equal(status, 200);
  assert.equal(body.reservoir, false);
  assert.match(body.snippet, /git = "https:\/\/github.com\/ccc-lean\/leanai"/);
  // 用 owner/repo 也查得到
  assert.equal((await get('/api/pkg/lean/ccc-lean%2Fleanai')).body.name, 'leanai');
});

test('pkg cpp：fmt 走 conan', async () => {
  const { status, body } = await get('/api/pkg/cpp/fmt');
  assert.equal(status, 200);
  assert.match(body.install.conan, /^fmt\/\d/);
  assert.equal(body.manifest, 'conanfile.txt');
});

test('錯誤處理', async () => {
  assert.equal((await get('/api/search?q=')).status, 400);
  assert.equal((await get('/api/search?q=x&eco=cobol')).status, 400);
  assert.equal((await get('/api/pkg/cpp/no-such-package-xyz')).status, 404);
  assert.equal((await get('/api/nope')).status, 404);
});

test('search 特殊字元不會變成萬用字元', async () => {
  const { body } = await get('/api/search?q=%25&eco=cpp');
  assert.equal(body.results[0].results.length, 0);
});

test('Rust / npm / pip 轉接官方 registry', { skip: !online }, async () => {
  const { body } = await get('/api/search?q=serde&eco=all&limit=5');
  const by = Object.fromEntries(body.results.map((r) => [r.eco, r]));
  assert.equal(by.rust.results[0].name, 'serde');
  assert.equal(by.rust.results[0].gip, 'gip install rust:serde');
  assert.ok(by.npm.results.length > 0);
  const pip = await get('/api/pkg/pip/requests');
  assert.equal(pip.body.name, 'requests');
  assert.equal(pip.body.snippet, 'pip install requests');
  const npm = await get('/api/pkg/npm/react');
  assert.equal(npm.body.name, 'react');
  assert.equal((await get('/api/pkg/rust/no-such-crate-gip-xyz')).status, 404);
});
