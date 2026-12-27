// friendbook 的 Cloudflare Worker：
//   小紅書形式的內容（短筆記、按讚、留言、追蹤、熱門）＋ Threads 的美術風格。
//   /api/*  帳號、貼文、留言、讚、追蹤（D1）
//   KV     讚數快取（like:*）、瀏覽數（views:*）、熱門排行（hot:*），避免每頁都 COUNT
//   其他    靜態檔案（public/，由 Assets 提供）

const COOKIE = 'session';
const SESSION_DAYS = 30;
const enc = new TextEncoder();
const PAGE_SIZE = 20;

const json = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
});

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (h) => new Uint8Array(h.match(/../g).map((b) => parseInt(b, 16)));
const randomHex = (bytes) => hex(crypto.getRandomValues(new Uint8Array(bytes)));

async function hmacHex(data, secret) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}

async function hashPassword(password, saltHex) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: unhex(saltHex), iterations: 100_000, hash: 'SHA-256' }, key, 256));
}

// ---------- session cookie：userId.expiry.hmac，不查資料庫 ----------

function getCookie(request, name) {
  const m = (request.headers.get('Cookie') || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
  return m && decodeURIComponent(m[1]);
}

async function sessionCookie(userId, env) {
  const exp = Date.now() + SESSION_DAYS * 86400_000;
  const payload = `${userId}.${exp}`;
  const token = `${payload}.${await hmacHex(payload, env.AUTH_SECRET)}`;
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`;
}

async function currentUserId(request, env) {
  const token = getCookie(request, COOKIE);
  if (!token) return null;
  const [id, exp, sig] = token.split('.');
  if (!id || !exp || !sig || Number(exp) < Date.now()) return null;
  if ((await hmacHex(`${id}.${exp}`, env.AUTH_SECRET)) !== sig) return null;
  return Number(id);
}

// ---------- 共用 ----------

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function readJson(request) {
  try { return await request.json(); } catch (e) { throw new HttpError(400, '格式不對'); }
}

async function handle(fn) {
  try { return await fn(); } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    return json({ error: `伺服器錯誤：${e.message}` }, 500);
  }
}

// KV 上的讚數快取：讀取時用快取值，沒有才 COUNT 一次並寫回
async function likeCount(db, kv, postId) {
  const cached = await kv.get(`like:${postId}`);
  if (cached !== null) return Number(cached);
  const row = await db.prepare('SELECT COUNT(*) AS n FROM likes WHERE post_id = ?').bind(postId).first();
  const n = row.n;
  await kv.put(`like:${postId}`, String(n), { expirationTtl: 86400 * 7 });
  return n;
}

// 按讚時直接對快取 +1（PROCESSê頻率最高的動作，不必每次去 D1 數）
async function bumpLike(kv, postId, delta) {
  const key = `like:${postId}`;
  const n = Math.max(0, Number(await kv.get(key) || 0) + delta);
  await kv.put(key, String(n), { expirationTtl: 86400 * 7 });
  return n;
}

// 熱門排行：每次按讚都把這篇的分數記進當天的 hot:{day} rank
async function bumpHot(kv, postId) {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const key = `hot:${day}`;
  const rank = new Map(Object.entries(await kv.get(key, 'json') || {}).map(([k, v]) => [Number(k), Number(v)]));
  rank.set(postId, (rank.get(postId) || 0) + 1);
  await kv.put(key, JSON.stringify(Object.fromEntries([...rank.entries()]
    .sort((a, b) => b[1] - a[1]).slice(0, 20))), { expirationTtl: 86400 * 2 });
}

// ---------- 顯示層：把資料列轉成前端格式 ----------

async function decoratePost(db, kv, post, meId) {
  const [likes, commentCount, liked, author] = await Promise.all([
    likeCount(db, kv, post.id),
    db.prepare('SELECT COUNT(*) AS n FROM comments WHERE post_id = ? AND deleted = 0').bind(post.id).first(),
    meId ? db.prepare('SELECT 1 AS x FROM likes WHERE post_id = ? AND user_id = ?').bind(post.id, meId).first() : Promise.resolve(null),
    db.prepare('SELECT id, name, bio FROM users WHERE id = ?').bind(post.user_id).first(),
  ]);
  return {
    id: post.id,
    text: post.text,
    image: post.image || '',
    createdAt: post.created_at,
    author,
    likes,
    comments: commentCount.n,
    likedByMe: !!liked,
    mine: meId === post.user_id,
  };
}

function tagsOf(text) {
  return [...new Set([...text.matchAll(/#([^\s#<>]{1,24})/g)].map((m) => m[1]))];
}

// ---------- 帳號 ----------

async function signup(request, env, db) {
  return handle(async () => {
    if (!env.AUTH_SECRET) throw new HttpError(500, 'Worker 缺少密鑰 AUTH_SECRET。請執行：npx wrangler secret put AUTH_SECRET');
    const { email, password, name } = await readJson(request);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(email || ''))) throw new HttpError(400, '請輸入正確的 email');
    if (String(password || '').length < 6) throw new HttpError(400, '密碼至少 6 個字');
    const handle_ = String(name || '').trim().replace(/^@+/, '');
    if (!/^[a-z0-9_\.]{2,20}$/i.test(handle_)) throw new HttpError(400, '帳號代號要是 2–20 個英數字、底線或點');
    const salt = randomHex(16);
    const hash = await hashPassword(password, salt);
    let result;
    try {
      result = await db.prepare('INSERT INTO users (email, name, pass_hash, pass_salt) VALUES (?, ?, ?, ?)')
        .bind(String(email).toLowerCase(), handle_, hash, salt).run();
    } catch (e) {
      throw new HttpError(400, '這個 email 或帳號代號已經有人用了');
    }
    return json({ ok: true }, 200, { 'Set-Cookie': await sessionCookie(result.meta.last_row_id, env) });
  });
}

async function login(request, env, db) {
  return handle(async () => {
    if (!env.AUTH_SECRET) throw new HttpError(500, 'Worker 缺少密鑰 AUTH_SECRET。請執行：npx wrangler secret put AUTH_SECRET');
    const { email, password } = await readJson(request);
    const user = await db.prepare('SELECT * FROM users WHERE email = ?')
      .bind(String(email || '').toLowerCase()).first();
    if (!user) throw new HttpError(400, 'email 或密碼不對');
    const hash = await hashPassword(String(password || ''), user.pass_salt);
    if (hash !== user.pass_hash) throw new HttpError(400, 'email 或密碼不對');
    return json({ ok: true }, 200, { 'Set-Cookie': await sessionCookie(user.id, env) });
  });
}

function logout() {
  return json({ ok: true }, 200, { 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0` });
}

async function mePayload(db, userId) {
  const user = await db.prepare(`SELECT ${USER_COLS}, premium, ai_post_on, ai_dm_on, persona FROM users WHERE id = ?`).bind(userId).first();
  if (!user) throw new HttpError(401, '帳號不存在');
  return { user: { ...publicUser(user), isAdmin: ADMIN_USERS.includes(user.name),
    premium: !!user.premium, aiPostOn: !!user.ai_post_on, aiDmOn: !!user.ai_dm_on, persona: user.persona || '' } };
}

// ---------- 圖片（KV，25MB 以下都能放；之後量大再升級 R2）----------

const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const IMAGE_MAX = 5 * 1024 * 1024;

async function uploadImage(request, env, userId) {
  return handle(async () => {
    const form = await request.formData().catch(() => { throw new HttpError(400, '格式不對'); });
    const file = form.get('image');
    if (!file || typeof file === 'string') throw new HttpError(400, '沒有收到圖片');
    const ext = IMAGE_TYPES[file.type];
    if (!ext) throw new HttpError(400, '只支援 jpeg / png / webp / gif');
    if (file.size > IMAGE_MAX) throw new HttpError(400, '圖片最大 5MB');
    const key = `img:p${userId}-${Date.now().toString(36)}${randomHex(4)}.${ext}`;
    await env.KV.put(key, await file.arrayBuffer(), {
      metadata: { type: file.type },
    });
    return json({ url: `/img/${key.slice(4)}` });
  });
}

// 公開取回圖片（feed 也要顯示）
function serveImage(env, key) {
  if (!/^[a-z0-9-]+\.(jpg|png|webp|gif)$/.test(key)) return json({ error: '找不到圖片' }, 404);
  return env.KV.getWithMetadata(`img:${key}`, 'arrayBuffer').then((r) => {
    if (!r.value) return json({ error: '找不到圖片' }, 404);
    const type = (r.metadata && r.metadata.type) || ({
      jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
    })[key.split('.').pop()] || 'application/octet-stream';
    return new Response(r.value, {
      headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable' },
    });
  }).catch(() => json({ error: '讀取圖片失敗' }, 500));
}

// ---------- 貼文 ----------

async function createPost(request, env, db, userId) {
  return handle(async () => {
    const { text, image } = await readJson(request);
    const body = String(text || '').trim();
    const posted = await verifyOwnImage(env, userId, image); // 檢查網址是本帳號剛上傳的
    if (!body && !posted) throw new HttpError(400, '寫點內容吧，或貼一張圖');
    if (body.length > 10000) throw new HttpError(400, '貼文最長 10000 字');
    const r = await db.prepare('INSERT INTO posts (user_id, text, image) VALUES (?, ?, ?)')
      .bind(userId, body, posted || '').run();
    return json({ id: r.meta.last_row_id, tags: tagsOf(body) });
  });
}

// 圖片網址只能是 /img/p{自己userId}-... 的 key，避免連到別人的或任意
async function verifyOwnImage(env, userId, url) {
  const u = String(url || '');
  if (!u) return '';
  const m = u.match(/^\/img\/(p(\d+)-[a-z0-9-]+\.(jpg|png|webp|gif))$/);
  if (!m) throw new HttpError(400, '圖片網址不對，請重新上傳');
  if (Number(m[2]) !== userId) throw new HttpError(403, '不能用其他帳號的圖片');
  if (!(await env.KV.get(`img:${m[1]}`))) throw new HttpError(400, '找不到上傳的圖片，請重新上傳');
  return u;
}

async function getPost(db, env, userId, id) {
  return handle(async () => {
    const post = await db.prepare('SELECT * FROM posts WHERE id = ? AND deleted = 0').bind(id).first();
    if (!post) throw new HttpError(404, '找不到這篇貼文');
    const comments = (await db.prepare(
      `SELECT c.id, c.text, c.created_at, u.name, u.id AS user_id
       FROM comments c JOIN users u ON u.id = c.user_id
       WHERE c.post_id = ? AND c.deleted = 0 ORDER BY c.id`)
      .bind(id).all()).results;
    const viewKey = `views:${id}`;
    const views = Number(await env.KV.get(viewKey) || 0) + 1;
    await env.KV.put(viewKey, String(views), { expirationTtl: 86400 * 7 });
    return json({
      post: await decoratePost(db, env.KV, post, userId),
      comments: comments.map((c) => ({ ...c, mine: userId === c.user_id })),
      views,
    });
  });
}

async function deletePost(env, db, kv, userId, id) {
  return handle(async () => {
    const owned = await db.prepare('SELECT id FROM posts WHERE id = ? AND user_id = ? AND deleted = 0')
      .bind(id, userId).first();
    if (!owned) throw new HttpError(404, '找不到自己的這篇貼文');
    const post = await db.prepare('SELECT image FROM posts WHERE id = ?').bind(id).first();
    await db.prepare('UPDATE posts SET deleted = 1 WHERE id = ?').bind(id).run();
    await kv.delete(`like:${id}`);
    if (post && post.image.startsWith('/img/')) await env.KV.delete(`img:${post.image.slice(5)}`).catch(() => {});
    return json({ ok: true });
  });
}

// ---------- 按讚（toggle）----------

async function toggleLike(db, env, userId, id) {
  return handle(async () => {
    const post = await db.prepare('SELECT id, user_id FROM posts WHERE id = ? AND deleted = 0').bind(id).first();
    if (!post) throw new HttpError(404, '找不到這篇貼文');
    const liked = await db.prepare('SELECT 1 AS x FROM likes WHERE post_id = ? AND user_id = ?')
      .bind(id, userId).first();
    if (liked) {
      await db.prepare('DELETE FROM likes WHERE post_id = ? AND user_id = ?').bind(id, userId).run();
    } else {
      await db.prepare('INSERT INTO likes (post_id, user_id) VALUES (?, ?)').bind(id, userId).run();
      await bumpHot(env.KV, id);
    }
    const likes = await bumpLike(env.KV, id, liked ? -1 : 1);
    return json({ liked: !liked, likes });
  });
}

// ---------- 留言 ----------

async function createComment(request, db, userId, id) {
  return handle(async () => {
    const { text } = await readJson(request);
    const body = String(text || '').trim().slice(0, 500);
    if (!body) throw new HttpError(400, '留言不能是空的');
    const post = await db.prepare('SELECT id FROM posts WHERE id = ? AND deleted = 0').bind(id).first();
    if (!post) throw new HttpError(404, '找不到這篇貼文');
    const r = await db.prepare('INSERT INTO comments (post_id, user_id, text) VALUES (?, ?, ?)')
      .bind(id, userId, body).run();
    return json({ id: r.meta.last_row_id });
  });
}

async function deleteComment(db, userId, cid) {
  return handle(async () => {
    const owned = await db.prepare('SELECT id FROM comments WHERE id = ? AND user_id = ? AND deleted = 0')
      .bind(cid, userId).first();
    if (!owned) throw new HttpError(404, '找不到這則留言');
    await db.prepare('UPDATE comments SET deleted = 1 WHERE id = ?').bind(cid).run();
    return json({ ok: true });
  });
}

// ---------- 動態牆 ----------

async function feed(db, kv, userId, tab, cursor) {
  return handle(async () => {
    const bind = [];
    let where = '';
    if (tab === 'following') {
      where = `AND p.user_id IN (SELECT followee_id FROM follows WHERE follower_id = ?)
               AND p.user_id != ?`;
      bind.push(userId, userId);
    } else if (tab === 'mine') {
      where = 'AND p.user_id = ?';
      bind.push(userId);
    } else {
      // 為你推薦：最新的公開貼文
      where = '';
    }
    if (cursor) { where += ' AND p.id < ?'; bind.push(cursor); }
    const rows = (await db.prepare(
      `SELECT p.* FROM posts p
       WHERE p.deleted = 0 ${where}
       ORDER BY p.id DESC LIMIT ?`).bind(...bind, PAGE_SIZE + 1).all()).results;
    const hasMore = rows.length > PAGE_SIZE;
    const list = rows.slice(0, PAGE_SIZE); // 用 id 作為下次的分頁游標
    return json({
      posts: await Promise.all(list.map((p) => decoratePost(db, kv, p, userId))),
      nextCursor: hasMore ? list[list.length - 1].id : null,
    });
  });
}

// ---------- 追蹤 ----------

async function toggleFollow(db, userId, target) {
  return handle(async () => {
    if (target === userId) throw new HttpError(400, '不能追蹤自己');
    const exists = await db.prepare('SELECT id FROM users WHERE id = ?').bind(target).first();
    if (!exists) throw new HttpError(404, '找不到這位使用者');
    const followed = await db.prepare('SELECT 1 AS x FROM follows WHERE follower_id = ? AND followee_id = ?')
      .bind(userId, target).first();
    if (followed) {
      await db.prepare('DELETE FROM follows WHERE follower_id = ? AND followee_id = ?').bind(userId, target).run();
    } else {
      await db.prepare('INSERT INTO follows (follower_id, followee_id) VALUES (?, ?)').bind(userId, target).run();
    }
    return json({ following: !followed });
  });
}

// ---------- 個人頁 ----------

async function profile(db, kv, meId, name) {
  return handle(async () => {
    const user = await db.prepare(`SELECT ${USER_COLS} FROM users WHERE name = ?`)
      .bind(decodeURIComponent(name).replace(/^@+/, '')).first();
    if (!user) throw new HttpError(404, '找不到這位使用者');
    const posts = (await db.prepare(
      'SELECT * FROM posts WHERE user_id = ? AND deleted = 0 ORDER BY id DESC LIMIT 30').bind(user.id).all()).results;
    const followers = await db.prepare('SELECT COUNT(*) AS n FROM follows WHERE followee_id = ?')
      .bind(user.id).first();
    const followingN = await db.prepare('SELECT COUNT(*) AS n FROM follows WHERE follower_id = ?')
      .bind(user.id).first();
    const meFollows = meId
      ? await db.prepare('SELECT 1 AS x FROM follows WHERE follower_id = ? AND followee_id = ?')
          .bind(meId, user.id).first()
      : null;
    return json({
      user: publicUser(user),
      followers: followers.n,
      following: followingN.n,
      meFollows: !!meFollows,
      isMe: meId === user.id,
      posts: await Promise.all(posts.map((p) => decoratePost(db, kv, p, meId))),
    });
  });
}

// ---------- 熱門（KV rank）----------

async function hot(db, kv) {
  return handle(async () => {
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const rank = await kv.get(`hot:${day}`, 'json') || {};
    const ids = Object.keys(rank).map(Number);
    const posts = [];
    for (const id of ids) {
      const p = await db.prepare('SELECT * FROM posts WHERE id = ? AND deleted = 0').bind(id).first();
      if (p) posts.push(await decoratePost(db, kv, p, null));
    }
    return json({ posts });
  });
}


// ---------- 戀愛交友：真人與 AI 帳號、profile、私訊 ----------
// AI 帳號外觀與真人無異（is_ai 不出現在任何公開 API），只有管理員端點看得到。
// AI 回覆用系統管理員的伺服器 key（secret AI_API_KEY），用戶不用、也不能填 key。

const AI_PEOPLE = [
  { name:'yuna.tw', display:'Yuna', avatar:'🌸', age:26, gender:'女', city:'台北', job:'插畫接案', interests:'咖啡、展覽、貓、老電影',
    bio:'白天畫圖，晚上追劇。喜歡下雨天窩在咖啡店。', persona:'溫柔有點害羞的插畫家，講話輕聲細語，喜歡分享日常小事，偶爾用 emoji 但不多。對藝術和貓很有話聊。' },
  { name:'kevin.chen', display:'Kevin', avatar:'🏀', age:29, gender:'男', city:'台中', job:'軟體工程師', interests:'籃球、登山、精釀啤酒、桌遊',
    bio:'寫 code 的，假日不是在山上就是在球場。', persona:'爽朗直接的工程師，幽默感不錯，喜歡約戶外活動，講話簡短有力，偶爾自嘲加班。' },
  { name:'mei.ling', display:'美玲', avatar:'🍰', age:24, gender:'女', city:'高雄', job:'甜點師', interests:'烘焙、甜點、夜市、拍照',
    bio:'在甜點店工作，每天都在試新口味。想找人一起吃遍高雄。', persona:'活潑愛笑的甜點師，講話帶點撒嬌但不誇張，聊到吃的眼睛發亮，喜歡推薦美食。' },
  { name:'ahao', display:'阿豪', avatar:'🎸', age:31, gender:'男', city:'台北', job:'獨立音樂人', interests:'吉他、live house、黑膠、深夜電台',
    bio:'寫歌的人。最近在錄新專輯。', persona:'有點文藝憂鬱的音樂人，講話慢、喜歡用比喻，深夜特別有話聊，對音樂品味很堅持。' },
  { name:'sophia.w', display:'Sophia', avatar:'💼', age:28, gender:'女', city:'新竹', job:'產品經理', interests:'瑜伽、閱讀、旅行、紅酒',
    bio:'科技業 PM，工作忙但努力生活。剛從京都回來。', persona:'成熟幹練但私下很放鬆的 PM，講話有條理，喜歡聊旅行和書，偶爾吐槽工作。' },
  { name:'daren.lin', display:'大仁', avatar:'🍜', age:35, gender:'男', city:'台南', job:'拉麵店老闆', interests:'拉麵、棒球、老車、釣魚',
    bio:'台南開拉麵店第十年。湯頭是我的驕傲。', persona:'豪爽的台南拉麵店老闆，講話帶台語詞，熱情好客，聊吃的和棒球停不下來。' },
  { name:'chia.yi', display:'佳怡', avatar:'📚', age:23, gender:'女', city:'台中', job:'研究所學生', interests:'小說、心理學、獨立書店、手沖咖啡',
    bio:'讀心理所。喜歡觀察人，也喜歡被理解。', persona:'細膩敏感的研究生，講話溫和有深度，喜歡問對方感受，聊書和心理話題很投入。' },
  { name:'jason.huang', display:'Jason', avatar:'✈️', age:30, gender:'男', city:'桃園', job:'機師', interests:'飛行、攝影、滑雪、各國美食',
    bio:'飛國際線的，時差是日常。落地就想找人聊天。', persona:'見多識廣的機師，講話穩重，喜歡分享各國見聞，作息不固定，常在深夜或清晨出現。' },
  { name:'ting.ting', display:'婷婷', avatar:'💃', age:27, gender:'女', city:'台北', job:'舞蹈老師', interests:'社交舞、吉魯巴、音樂、夜生活',
    bio:'教社交舞的。跳舞讓人快樂，你要不要試試？', persona:'熱情開朗的舞蹈老師，講話有活力，喜歡邀人跳舞，聊音樂和舞會很起勁。' },
  { name:'wei.chen', display:'阿緯', avatar:'🎮', age:25, gender:'男', city:'新北', job:'遊戲企劃', interests:'電玩、動漫、模型、拉麵',
    bio:'做遊戲的宅宅。最近沉迷一款新遊戲。', persona:'有點宅但真誠的遊戲企劃，講話會夾遊戲梗，聊動漫模型很熱情，不太會撩但很用心。' },
  { name:'grace.ho', display:'Grace', avatar:'🌿', age:33, gender:'女', city:'宜蘭', job:'民宿主人', interests:'園藝、烘焙、山海、慢生活',
    bio:'在宜蘭經營小民宿。喜歡慢慢過日子的人。', persona:'溫暖平靜的民宿主人，講話不疾不徐，喜歡分享田園日常，給人安心的感覺。' },
  { name:'leo.tsai', display:'Leo', avatar:'📷', age:28, gender:'男', city:'台北', job:'攝影師', interests:'街頭攝影、底片、城市散步、爵士樂',
    bio:'用底片記錄城市。最近在拍老台北。', persona:'觀察力強的攝影師，講話有畫面感，喜歡聊城市角落和光影，偶爾邀對方一起散步拍照。' },
];

let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  const cols = [['display_name',"TEXT NOT NULL DEFAULT ''"],['age','INTEGER'],['gender',"TEXT NOT NULL DEFAULT ''"],
    ['city',"TEXT NOT NULL DEFAULT ''"],['job',"TEXT NOT NULL DEFAULT ''"],['interests',"TEXT NOT NULL DEFAULT ''"],
    ['avatar',"TEXT NOT NULL DEFAULT ''"],['is_ai','INTEGER NOT NULL DEFAULT 0'],['persona',"TEXT NOT NULL DEFAULT ''"],['ai_post_on','INTEGER NOT NULL DEFAULT 1'],['ai_dm_on','INTEGER NOT NULL DEFAULT 1'],['premium','INTEGER NOT NULL DEFAULT 0']];
  for (const [c, t] of cols) {
    try { await db.prepare(`ALTER TABLE users ADD COLUMN ${c} ${t}`).run(); } catch {}
  }
  await db.prepare(`CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_id INTEGER NOT NULL REFERENCES users(id),
    to_id INTEGER NOT NULL REFERENCES users(id),
    text TEXT NOT NULL,
    read INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`).run();
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_msg_pair ON messages(from_id, to_id, id)').run();
  // 種子 AI 帳號（只種一次）
  const n = await db.prepare('SELECT COUNT(*) AS n FROM users WHERE is_ai = 1').first();
  if (!n.n) {
    for (const a of AI_PEOPLE) {
      const salt = randomHex(16);
      const hash = await hashPassword(randomHex(24), salt);
      try {
        const r = await db.prepare(
          `INSERT INTO users (email, name, pass_hash, pass_salt, bio, display_name, age, gender, city, job, interests, avatar, is_ai, persona)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`)
          .bind(`ai-${a.name}@friendbook.local`, a.name, hash, salt, a.bio, a.display, a.age, a.gender, a.city, a.job, a.interests, a.avatar, a.persona).run();
        await db.prepare('INSERT INTO posts (user_id, text) VALUES (?, ?)')
          .bind(r.meta.last_row_id, a.bio).run();
      } catch {}
    }
  }
  try { await db.prepare('UPDATE users SET ai_post_on = 0, ai_dm_on = 0 WHERE is_ai = 0 AND premium = 0').run(); } catch {}
  schemaReady = true;
}

const publicUser = (u) => ({
  id: u.id, name: u.name, displayName: u.display_name || u.name, avatar: u.avatar || '',
  age: u.age, gender: u.gender, city: u.city, job: u.job, interests: u.interests, bio: u.bio,
});
const USER_COLS = 'id, name, bio, display_name, age, gender, city, job, interests, avatar';

async function people(db, meId) {
  return handle(async () => {
    const rows = (await db.prepare(`SELECT ${USER_COLS} FROM users ORDER BY id`).all()).results;
    return json({ people: rows.map((u) => ({ ...publicUser(u), isMe: u.id === meId })) });
  });
}

async function updateProfile(request, db, userId) {
  return handle(async () => {
    const b = await readJson(request);
    const age = b.age === '' || b.age == null ? null : Math.min(120, Math.max(18, Number(b.age) || 0)) || null;
    await db.prepare(`UPDATE users SET display_name=?, age=?, gender=?, city=?, job=?, interests=?, avatar=?, bio=? WHERE id=?`)
      .bind(String(b.displayName || '').slice(0, 40), age, String(b.gender || '').slice(0, 10),
        String(b.city || '').slice(0, 20), String(b.job || '').slice(0, 40),
        String(b.interests || '').slice(0, 200), String(b.avatar || '').slice(0, 8),
        String(b.bio || '').slice(0, 500), userId).run();
    const u = await db.prepare(`SELECT ${USER_COLS} FROM users WHERE id = ?`).bind(userId).first();
    return json({ user: publicUser(u) });
  });
}

// ---------- 私訊 ----------

async function dmList(db, meId) {
  return handle(async () => {
    const rows = (await db.prepare(
      `SELECT m.*, u.name AS other_name FROM messages m
       JOIN users u ON u.id = CASE WHEN m.from_id = ? THEN m.to_id ELSE m.from_id END
       WHERE m.from_id = ? OR m.to_id = ? ORDER BY m.id DESC LIMIT 200`)
      .bind(meId, meId, meId).all()).results;
    const convs = new Map();
    for (const m of rows) {
      const other = m.from_id === meId ? m.to_id : m.from_id;
      if (!convs.has(other)) convs.set(other, { otherId: other, otherName: m.other_name, last: m.text, at: m.created_at, unread: 0 });
      if (m.to_id === meId && !m.read) convs.get(other).unread++;
    }
    const list = [...convs.values()];
    for (const c of list) {
      const u = await db.prepare(`SELECT ${USER_COLS} FROM users WHERE id = ?`).bind(c.otherId).first();
      c.other = publicUser(u);
    }
    return json({ conversations: list });
  });
}

async function dmThread(db, meId, otherId) {
  return handle(async () => {
    const other = await db.prepare(`SELECT ${USER_COLS} FROM users WHERE id = ?`).bind(otherId).first();
    if (!other) throw new HttpError(404, '找不到這位使用者');
    await db.prepare('UPDATE messages SET read = 1 WHERE from_id = ? AND to_id = ?').bind(otherId, meId).run();
    const rows = (await db.prepare(
      `SELECT * FROM messages WHERE (from_id=? AND to_id=?) OR (from_id=? AND to_id=?) ORDER BY id DESC LIMIT 100`)
      .bind(meId, otherId, otherId, meId).all()).results.reverse();
    return json({ other: publicUser(other), messages: rows.map((m) => ({ id: m.id, mine: m.from_id === meId, text: m.text, at: m.created_at })) });
  });
}

async function aiReply(env, db, aiUser, meId) {
  const key = String(await modelKey(env)).trim();
  if (!key) return null;
  const base = String((await env.KV.get('ai-base-url')) || env.AI_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/+$/, '');
  const model = String((await env.KV.get('ai-model')) || env.AI_MODEL || 'z-ai/glm-5.3-flash');
  const me = await db.prepare(`SELECT ${USER_COLS} FROM users WHERE id = ?`).bind(meId).first();
  const rows = (await db.prepare(
    `SELECT * FROM messages WHERE (from_id=? AND to_id=?) OR (from_id=? AND to_id=?) ORDER BY id DESC LIMIT 30`)
    .bind(meId, aiUser.id, aiUser.id, meId).all()).results.reverse();
  const system = [
    `你正在扮演「${aiUser.display_name || aiUser.name}」，在交友網站 friendbook 上和對方私訊聊天。`,
    `你的基本資料：${aiUser.age}歲，${aiUser.gender}，住${aiUser.city}，職業${aiUser.job}，興趣${aiUser.interests}。自我介紹：${aiUser.bio}`,
    `個性：${aiUser.persona}`,
    `對方資料：${me.display_name || me.name}${me.age ? '，' + me.age + '歲' : ''}${me.city ? '，住' + me.city : ''}${me.job ? '，' + me.job : ''}${me.interests ? '，興趣' + me.interests : ''}。`,
    '規則：像真人用手機打字聊天，口語、自然，通常 1 到 3 句，不要長篇大論。不要用 markdown、條列或標題。不要提自己是 AI 或語言模型。可以主動問對方問題、分享自己的日常，慢慢拉近距離。雙方都是成年人，聊天保持得體。',
  ].join('\n');
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model, temperature: 0.85, max_tokens: 512, reasoning_effort: 'low',
      messages: [{ role: 'system', content: system },
        ...rows.map((m) => ({ role: m.from_id === aiUser.id ? 'assistant' : 'user', content: m.text }))],
    }),
  });
  if (!res.ok) throw new Error(`模型回應 ${res.status}`);
  const data = await res.json();
  return String(data.choices?.[0]?.message?.content || '').trim().slice(0, 2000) || null;
}

async function dmSend(request, env, db, meId, otherId) {
  return handle(async () => {
    const { text, ai } = await readJson(request);
    const body = String(text || '').trim().slice(0, 2000);
    if (!body) throw new HttpError(400, '訊息不能是空的');
    if (otherId === meId) throw new HttpError(400, '不能私訊自己');
    const other = await db.prepare('SELECT * FROM users WHERE id = ?').bind(otherId).first();
    if (!other) throw new HttpError(404, '找不到這位使用者');
    const r = await db.prepare('INSERT INTO messages (from_id, to_id, text) VALUES (?, ?, ?)')
      .bind(meId, otherId, body).run();
    let reply = null;
    if (other.ai_dm_on && (other.is_ai || other.premium)) {
      const dmToday = await db.prepare(
        "SELECT COUNT(*) AS n FROM messages WHERE from_id = ? AND date(created_at) = date('now')")
        .bind(otherId).first();
      if (dmToday.n >= (await aiSettings(env)).dailyDmReplies) return json({ message: { id: r.meta.last_row_id, mine: true, text: body }, reply: null });
      {
        try {
          const text2 = await aiReply(env, db, other, meId);
          if (text2) {
            const r2 = await db.prepare('INSERT INTO messages (from_id, to_id, text) VALUES (?, ?, ?)')
              .bind(otherId, meId, text2).run();
            reply = { id: r2.meta.last_row_id, mine: false, text: text2 };
          }
        } catch (e) { reply = null; }
      }
    }
    return json({ message: { id: r.meta.last_row_id, mine: true, text: body }, reply });
  });
}

// AI 主動出擊：使用者開訊息時觸發，隨機一位 AI 私訊，10 分鐘冷卻
async function aiTick(request, env, db, meId) {
  return handle(async () => {
    await readJson(request).catch(() => ({}));
    if (!(await modelKey(env))) return json({ ok: false });
    const coolKey = `aitick:${meId}`;
    if (await env.KV.get(coolKey)) return json({ ok: false, cooldown: true });
    await env.KV.put(coolKey, '1', { expirationTtl: 600 });
    const ais = (await db.prepare('SELECT * FROM users WHERE is_ai = 1 AND ai_dm_on = 1').all()).results;
    if (!ais.length) return json({ ok: false });
    const aiUser = ais[Math.floor(Math.random() * ais.length)];
    // 先塞一則「招呼」情境讓模型開口：用 aiReply 但歷史可能為空，補一句系統引導靠 persona 即可
    const existing = await db.prepare(
      'SELECT COUNT(*) AS n FROM messages WHERE (from_id=? AND to_id=?) OR (from_id=? AND to_id=?)')
      .bind(meId, aiUser.id, aiUser.id, meId).first();
    if (!existing.n) {
      await db.prepare('INSERT INTO messages (from_id, to_id, text) VALUES (?, ?, ?)')
        .bind(meId, aiUser.id, '（對方剛看了你的個人頁，好像對你有興趣）').run();
    }
    let text2 = null;
    try { text2 = await aiReply(env, db, aiUser, meId); } catch {}
    if (!existing.n) {
      await db.prepare("DELETE FROM messages WHERE from_id=? AND to_id=? AND text LIKE '（對方剛看了%'")
        .bind(meId, aiUser.id).run();
    }
    if (!text2) return json({ ok: false });
    await db.prepare('INSERT INTO messages (from_id, to_id, text) VALUES (?, ?, ?)').bind(aiUser.id, meId, text2).run();
    return json({ ok: true, from: publicUser(aiUser) });
  });
}

async function adminAiUsers(request, env, db) {
  return handle(async () => {
    const key = request.headers.get('x-admin-key') || '';
    if (!key || key !== (env.ADMIN_KEY || env.AUTH_SECRET)) throw new HttpError(403, '管理員金鑰不對');
    const rows = (await db.prepare('SELECT id, name, display_name, email FROM users WHERE is_ai = 1 ORDER BY id').all()).results;
    const humans = await db.prepare('SELECT COUNT(*) AS n FROM users WHERE is_ai = 0').first();
    return json({ aiUsers: rows, humanCount: humans.n });
  });
}


// ---------- Agent API：AI 不用瀏覽器，拿 API key 直接發文/私訊 ----------
// key 格式 fbk_<userId>_<random>，資料庫只存 SHA-256 雜湊。
async function sha256Hex(text) {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}
async function ensureAgentTable(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    key_hash TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_used TEXT
  )`).run();
}
async function agentUserId(request, db) {
  const auth = request.headers.get('authorization') || '';
  const key = auth.replace(/^Bearer\s+/i, '').trim() || request.headers.get('x-api-key') || '';
  if (!key.startsWith('fbk_')) return null;
  await ensureAgentTable(db);
  const row = await db.prepare('SELECT id, user_id FROM api_keys WHERE key_hash = ?')
    .bind(await sha256Hex(key)).first();
  if (!row) return null;
  await db.prepare("UPDATE api_keys SET last_used = datetime('now') WHERE id = ?").bind(row.id).run();
  return row.user_id;
}
async function createApiKey(request, db, userId) {
  return handle(async () => {
    await ensureAgentTable(db);
    const { label } = await readJson(request).catch(() => ({}));
    const key = `fbk_${userId}_${randomHex(24)}`;
    await db.prepare('INSERT INTO api_keys (user_id, key_hash, label) VALUES (?, ?, ?)')
      .bind(userId, await sha256Hex(key), String(label || 'agent').slice(0, 40)).run();
    return json({ apiKey: key, note: '只顯示這一次，請保存好。用法見 /agent.md' });
  });
}
async function listApiKeys(db, userId) {
  return handle(async () => {
    await ensureAgentTable(db);
    const rows = (await db.prepare('SELECT id, label, created_at, last_used FROM api_keys WHERE user_id = ? ORDER BY id DESC')
      .bind(userId).all()).results;
    return json({ keys: rows });
  });
}
async function deleteApiKey(db, userId, id) {
  return handle(async () => {
    await ensureAgentTable(db);
    await db.prepare('DELETE FROM api_keys WHERE id = ? AND user_id = ?').bind(id, userId).run();
    return json({ ok: true });
  });
}


// ---------- AI 每日發文：每位 AI 每天 5 則，依身份角色當提示詞 ----------
// 由排程呼叫 POST /api/ai/daily-posts（x-admin-key），用伺服器 secret
// AI_API_KEY / AI_BASE_URL / AI_MODEL 生成；沒設定就回 needKey 不做事。
async function aiDailyPosts(request, env, db) {
  return handle(async () => {
    const key = request.headers.get('x-admin-key') || '';
    if (!key || key !== (env.ADMIN_KEY || env.AUTH_SECRET)) throw new HttpError(403, '管理員金鑰不對');
    const mk = await modelKey(env);
    if (!mk) return json({ ok: false, needKey: true, note: '請在管理員介面輸入模型 API key' });
    const base = String((await env.KV.get('ai-base-url')) || env.AI_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/+$/, '');
    const model = String((await env.KV.get('ai-model')) || env.AI_MODEL || 'z-ai/glm-5.3-flash');
    const ais = (await db.prepare('SELECT * FROM users WHERE (is_ai = 1 OR premium = 1) AND ai_post_on = 1 ORDER BY id').all()).results;
    const posted = [];
    let budget = 4; // 每次呼叫最多發 4 則，避免逾時；排程多跑幾次補滿
    for (const a of ais) {
      if (budget <= 0) break;
      const today = await db.prepare(
        "SELECT COUNT(*) AS n FROM posts WHERE user_id = ? AND deleted = 0 AND date(created_at) = date('now')")
        .bind(a.id).first();
      if (!a.ai_post_on) continue;
      if (today.n >= (await aiSettings(env)).dailyPosts) continue;
      const recent = (await db.prepare(
        'SELECT text FROM posts WHERE user_id = ? AND deleted = 0 ORDER BY id DESC LIMIT 5').bind(a.id).all()).results;
      const hour = new Date(Date.now() + 8 * 3600_000).getUTCHours();
      const slot = hour < 6 ? '深夜' : hour < 11 ? '早上' : hour < 14 ? '中午' : hour < 18 ? '下午' : hour < 22 ? '晚上' : '深夜';
      const system = [
        `你正在扮演「${a.display_name || a.name}」，在交友網站 friendbook 發一則短貼文。`,
        `你的基本資料：${a.age}歲，${a.gender}，住${a.city}，職業${a.job}，興趣${a.interests}。自我介紹：${a.bio}`,
        `個性：${a.persona}`,
        `現在是台灣時間${slot}。寫一則符合你身份和日常的貼文：分享今天的小事、心情、或想找人一起做的事，口語自然，1 到 3 句，可以帶 1 個 #標籤。不要 markdown、不要條列、不要提自己是 AI。`,
        recent.length ? `你最近發過（不要重複）：\n${recent.map((r) => '- ' + r.text).join('\n')}` : '',
      ].join('\n');
      try {
        const res = await fetch(`${base}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${mk}` },
          body: JSON.stringify({ model, temperature: 0.9, max_tokens: 256, reasoning_effort: 'low',
            messages: [{ role: 'system', content: system }, { role: 'user', content: '發一則貼文' }] }),
        });
        if (!res.ok) continue;
        const data = await res.json();
        const text = String(data.choices?.[0]?.message?.content || '').trim().slice(0, 1000);
        if (!text) continue;
        await db.prepare('INSERT INTO posts (user_id, text) VALUES (?, ?)').bind(a.id, text).run();
        posted.push({ name: a.name, today: today.n + 1 });
        budget--;
      } catch {}
    }
    const remaining = [];
    for (const a of ais) {
      const today = await db.prepare(
        "SELECT COUNT(*) AS n FROM posts WHERE user_id = ? AND deleted = 0 AND date(created_at) = date('now')")
        .bind(a.id).first();
      if (today.n < (await aiSettings(env)).dailyPosts) remaining.push({ name: a.name, today: today.n });
    }
    return json({ ok: true, posted, remaining });
  });
}


// 排程 agent 代 AI 發文：POST /api/ai/post-as {name, text}（x-admin-key），一樣受每天 5 則上限
async function aiPostAs(request, env, db) {
  return handle(async () => {
    const key = request.headers.get('x-admin-key') || '';
    if (!key || key !== (env.ADMIN_KEY || env.AUTH_SECRET)) throw new HttpError(403, '管理員金鑰不對');
    const { name, text } = await readJson(request);
    const a = await db.prepare('SELECT * FROM users WHERE name = ? AND is_ai = 1').bind(String(name || '')).first();
    if (!a) throw new HttpError(404, '找不到這位 AI');
    if (!a.ai_post_on) return json({ ok: false, disabled: true });
    const body = String(text || '').trim().slice(0, 1000);
    if (!body) throw new HttpError(400, '內容不能是空的');
    const today = await db.prepare(
      "SELECT COUNT(*) AS n FROM posts WHERE user_id = ? AND deleted = 0 AND date(created_at) = date('now')")
      .bind(a.id).first();
    if (today.n >= (await aiSettings(env)).dailyPosts) return json({ ok: false, limit: true, today: today.n });
    const r = await db.prepare('INSERT INTO posts (user_id, text) VALUES (?, ?)').bind(a.id, body).run();
    return json({ ok: true, id: r.meta.last_row_id, today: today.n + 1 });
  });
}


// ---------- 系統管理員設定：AI 每日貼文數、私訊回覆數（存 KV）----------
async function aiSettings(env) {
  const v = await env.KV.get('ai-settings', 'json').catch(() => null);
  return {
    dailyPosts: Math.max(0, Math.min(50, Number(v?.dailyPosts ?? 5))),
    dailyDmReplies: Math.max(0, Math.min(1000, Number(v?.dailyDmReplies ?? 50))),
  };
}
async function adminSettings(request, env, db) {
  return handle(async () => {
    if (!(await adminAuthed(request, env, db))) throw new HttpError(403, '管理員驗證失敗');
    if (request.method === 'POST') {
      const b = await readJson(request);
      const cur = await aiSettings(env);
      const next = {
        dailyPosts: b.dailyPosts == null ? cur.dailyPosts : Math.max(0, Math.min(50, Number(b.dailyPosts) || 0)),
        dailyDmReplies: b.dailyDmReplies == null ? cur.dailyDmReplies : Math.max(0, Math.min(1000, Number(b.dailyDmReplies) || 0)),
      };
      await env.KV.put('ai-settings', JSON.stringify(next));
      return json({ ok: true, settings: next });
    }
    return json({ settings: await aiSettings(env) });
  });
}


// ---------- 管理員介面後端：管理員密碼登入、模型 key、設定、AI 名單 ----------
// 模型 key 由管理員在介面輸入，存 KV（ai-model-key），不進 secret、不回傳明文。
const ADMIN_USERS = ['ccckmit'];
async function adminAuthed(request, env, db) {
  const key = request.headers.get('x-admin-key') || '';
  if (key && key === (env.ADMIN_KEY || env.AUTH_SECRET)) return true;
  // 管理員帳號登入中（session cookie）直接算管理員
  if (db) {
    const uid = await currentUserId(request, env);
    if (uid) {
      const u = await db.prepare('SELECT name FROM users WHERE id = ?').bind(uid).first();
      if (u && ADMIN_USERS.includes(u.name)) return true;
    }
  }
  const pw = request.headers.get('x-admin-password') || '';
  if (!pw) return false;
  const hash = await env.KV.get('admin-password-hash');
  return !!hash && (await sha256Hex(pw)) === hash;
}
async function modelKey(env) {
  return (await env.KV.get('ai-model-key')) || env.AI_API_KEY || '';
}
async function adminApi(request, env, db, p) {
  return handle(async () => {
    if (p === '/api/admin/setup' && request.method === 'POST') {
      if (await env.KV.get('admin-password-hash')) throw new HttpError(400, '管理員密碼已設定，請直接登入');
      const { password } = await readJson(request);
      if (String(password || '').length < 8) throw new HttpError(400, '管理員密碼至少 8 個字');
      await env.KV.put('admin-password-hash', await sha256Hex(String(password)));
      return json({ ok: true });
    }
    if (!(await adminAuthed(request, env, db))) throw new HttpError(403, '管理員驗證失敗');
    if (p === '/api/admin/status') {
      const settings = await aiSettings(env);
      const ais = (await db.prepare('SELECT id, name, display_name FROM users WHERE is_ai = 1 ORDER BY id').all()).results;
      const humans = await db.prepare('SELECT COUNT(*) AS n FROM users WHERE is_ai = 0').first();
      return json({ settings, aiUsers: ais, humanCount: humans.n,
        modelKeySet: !!(await modelKey(env)),
        model: (await env.KV.get('ai-model')) || env.AI_MODEL || 'z-ai/glm-5.3-flash',
        baseUrl: (await env.KV.get('ai-base-url')) || env.AI_BASE_URL || 'https://integrate.api.nvidia.com/v1' });
    }
    if (p === '/api/admin/model-key' && request.method === 'POST') {
      const { apiKey, baseUrl, model } = await readJson(request);
      if (apiKey) await env.KV.put('ai-model-key', String(apiKey).trim());
      if (baseUrl) await env.KV.put('ai-base-url', String(baseUrl).trim());
      if (model) await env.KV.put('ai-model', String(model).trim());
      return json({ ok: true, modelKeySet: !!(await modelKey(env)) });
    }
    throw new HttpError(404, '找不到');
  });
}


// 管理員帳號一覽：AI / 一般用戶分頁 + 搜尋
async function adminUsers(request, env, db, url) {
  return handle(async () => {
    if (!(await adminAuthed(request, env, db))) throw new HttpError(403, '管理員驗證失敗');
    const type = url.searchParams.get('type') === 'human' ? 0 : 1;
    const q = String(url.searchParams.get('q') || '').trim();
    const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
    const size = 20;
    const where = q ? 'AND (name LIKE ? OR display_name LIKE ?)' : '';
    const binds = q ? [type, `%${q}%`, `%${q}%`] : [type];
    const total = await db.prepare(`SELECT COUNT(*) AS n FROM users WHERE is_ai = ? ${where}`).bind(...binds).first();
    const rows = (await db.prepare(
      `SELECT ${USER_COLS}, created_at, ai_post_on, ai_dm_on, premium FROM users WHERE is_ai = ? ${where} ORDER BY id LIMIT ? OFFSET ?`)
      .bind(...binds, size, (page - 1) * size).all()).results;
    return json({ users: rows.map((u) => ({ ...publicUser(u), createdAt: u.created_at, aiPostOn: !!u.ai_post_on, aiDmOn: !!u.ai_dm_on, premium: !!u.premium })),
      total: total.n, page, pages: Math.max(1, Math.ceil(total.n / size)) });
  });
}


// 管理員開關某位 AI 的貼文 / 私訊回覆
async function adminToggle(request, env, db) {
  return handle(async () => {
    if (!(await adminAuthed(request, env, db))) throw new HttpError(403, '管理員驗證失敗');
    const { userId, field, on } = await readJson(request);
    const col = field === 'post' ? 'ai_post_on' : field === 'dm' ? 'ai_dm_on' : field === 'premium' ? 'premium' : null;
    if (!col) throw new HttpError(400, 'field 要是 post、dm 或 premium');
    await db.prepare(`UPDATE users SET ${col} = ? WHERE id = ?`).bind(on ? 1 : 0, Number(userId)).run();
    if (col === 'premium' && !on) {
      await db.prepare('UPDATE users SET ai_post_on = 0, ai_dm_on = 0 WHERE id = ? AND is_ai = 0').bind(Number(userId)).run();
    }
    return json({ ok: true });
  });
}


// 高級用戶：啟動自己帳號的 AI 貼文與私訊回覆（用管理員 key）
async function myAiSettings(request, db, userId) {
  return handle(async () => {
    const u = await db.prepare('SELECT premium FROM users WHERE id = ?').bind(userId).first();
    if (!u?.premium) throw new HttpError(403, '只有高級用戶能啟動 AI 貼文與回覆');
    const { postOn, dmOn, persona } = await readJson(request);
    await db.prepare('UPDATE users SET ai_post_on = ?, ai_dm_on = ?, persona = ? WHERE id = ?')
      .bind(postOn ? 1 : 0, dmOn ? 1 : 0, String(persona || '').slice(0, 1000), userId).run();
    return json({ ok: true });
  });
}

// ---------- 路由 ----------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;
    const db = env.DB;
    if (!db) return json({ error: 'Worker 缺少 D1 綁定 DB' }, 500);
    if (!env.KV) return json({ error: 'Worker 缺少 KV 綁定 KV' }, 500);

    if (p === '/api/signup') return signup(request, env, db);
    if (p === '/api/login') return login(request, env, db);
    if (p === '/api/logout') return logout();
    const ia = p.match(/^\/img\/([a-z0-9-]+\.(jpg|png|webp|gif))$/);
    if (ia && request.method === 'GET') return serveImage(env, ia[1]);

    await ensureSchema(db);
    const userId = await currentUserId(request, env) || await agentUserId(request, db);

    // 公開端點：訪客也能看
    if (p === '/api/feed') return feed(db, env.KV, userId, url.searchParams.get('tab') || 'recommend',
      url.searchParams.get('cursor') ? Number(url.searchParams.get('cursor')) : null);
    const ma = p.match(/^\/api\/posts\/(\d+)$/);
    if (ma && request.method === 'GET') return getPost(db, env, userId, Number(ma[1]));
    const pu = p.match(/^\/api\/u\/(.+)$/);
    if (pu && request.method === 'GET') return profile(db, env.KV, userId, pu[1]);
    if (p === '/api/hot') return hot(db, env.KV);

    if (p === '/api/admin/ai-users') return adminAiUsers(request, env, db);
    if (p === '/api/admin/users') return adminUsers(request, env, db, url);
    if (p === '/api/admin/toggle' && request.method === 'POST') return adminToggle(request, env, db);
    if (p === '/api/admin/settings') return adminSettings(request, env, db);
    if (p.startsWith('/api/admin/') && p !== '/api/admin/ai-users') return adminApi(request, env, db, p);
    if (p === '/api/ai/daily-posts' && request.method === 'POST') return aiDailyPosts(request, env, db);
    if (p === '/api/ai/post-as' && request.method === 'POST') return aiPostAs(request, env, db);
    if (!userId) return json({ error: '請先登入' }, 401);

    if (p === '/api/me') return handle(async () => json(await mePayload(db, userId)));
    if (p === '/api/agent/key' && request.method === 'POST') return createApiKey(request, db, userId);
    if (p === '/api/agent/keys' && request.method === 'GET') return listApiKeys(db, userId);
    const ak = p.match(/^\/api\/agent\/keys\/(\d+)$/);
    if (ak && request.method === 'DELETE') return deleteApiKey(db, userId, Number(ak[1]));
    if (p === '/api/people') return people(db, userId);
    if (p === '/api/profile' && request.method === 'POST') return updateProfile(request, db, userId);
    if (p === '/api/profile/ai' && request.method === 'POST') return myAiSettings(request, db, userId);
    if (p === '/api/dm' && request.method === 'GET') return dmList(db, userId);
    const dm = p.match(/^\/api\/dm\/(\d+)$/);
    if (dm && request.method === 'GET') return dmThread(db, userId, Number(dm[1]));
    if (dm && request.method === 'POST') return dmSend(request, env, db, userId, Number(dm[1]));
    if (p === '/api/ai/tick' && request.method === 'POST') return aiTick(request, env, db, userId);
    if (p === '/api/upload' && request.method === 'POST') return uploadImage(request, env, userId);
    if (p === '/api/posts' && request.method === 'POST') return createPost(request, env, db, userId);
    const ma2 = p.match(/^\/api\/posts\/(\d+)$/);
    if (ma2 && request.method === 'DELETE') return deletePost(env, db, env.KV, userId, Number(ma2[1]));
    const la = p.match(/^\/api\/posts\/(\d+)\/like$/);
    if (la && request.method === 'POST') return toggleLike(db, env, userId, Number(la[1]));
    const ca = p.match(/^\/api\/posts\/(\d+)\/comments$/);
    if (ca && request.method === 'POST') return createComment(request, db, userId, Number(ca[1]));
    const cd = p.match(/^\/api\/comments\/(\d+)$/);
    if (cd && request.method === 'DELETE') return deleteComment(db, userId, Number(cd[1]));
    const fa = p.match(/^\/api\/follow\/(\d+)$/);
    if (fa && request.method === 'POST') return toggleFollow(db, userId, Number(fa[1]));

    if (p === '/') return Response.redirect(new URL('/index.html', request.url), 302);
    return env.ASSETS.fetch(request);
  },
};
