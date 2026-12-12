/**
 * 玄谈 · 聊天服务器
 *
 * 纯 Node 实现，零第三方依赖。需要 Node 18+。
 *   node index.js
 *
 * 环境变量：
 *   PORT      监听端口，默认 3000
 *   DATA_DIR  数据目录，默认 ./data（data.json + files/ 都放这里）
 *
 * 官方账号首次启动自动创建：admin / zhujun0909
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { makeCaptcha } = require('./captcha');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const FILES_DIR = path.join(DATA_DIR, 'files');

fs.mkdirSync(FILES_DIR, { recursive: true });

// 体积上限（可用环境变量调，默认已经放得很宽）
const MB = 1024 * 1024;
const MAX_BODY = Number(process.env.MAX_BODY_MB || 160) * MB;   // 整个请求体
const MAX_IMAGE = Number(process.env.MAX_IMAGE_MB || 25) * MB;  // 聊天图片
const MAX_AVATAR = Number(process.env.MAX_AVATAR_MB || 6) * MB; // 头像
const MAX_FILE = Number(process.env.MAX_FILE_MB || 100) * MB;   // 普通文件

// ---------------------------------------------------------------- 数据

const db = {
  users: {},
  conversations: {},
  messages: {},
  tokens: {},
  captchas: {},
  redpackets: {},
  aiConfig: { token: '', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com' },
};

function load() {
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    ['users', 'conversations', 'messages', 'tokens', 'captchas', 'redpackets'].forEach((k) => {
      if (raw[k]) db[k] = raw[k];
    });
  } catch (e) {
    console.error('读取数据失败：', e.message);
  }
}

let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.writeFileSync(DATA_FILE, JSON.stringify(db));
    } catch (e) {
      console.error('保存数据失败：', e.message);
    }
  }, 300);
}

// ---------------------------------------------------------------- 工具

const uid = () => crypto.randomBytes(8).toString('hex');
const now = () => Date.now();
const hashPassword = (password, salt) => crypto.scryptSync(password, salt, 32).toString('hex');

function pub(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    nickname: user.nickname,
    avatar: user.avatar || '',
    color: user.color || 0,
    title: user.title || '',
    coins: user.coins || 0,
    isAdmin: !!user.isAdmin,
    items: Array.isArray(user.items) ? user.items : [],
    hasPayPass: !!user.payPass,
    aiReady: !!user.aiReady,
  };
}

function findUserByName(name) {
  const lower = String(name || '').toLowerCase();
  return Object.values(db.users).find((u) => u.username.toLowerCase() === lower);
}

function createUser(username, password, nickname, avatar, color) {
  const salt = crypto.randomBytes(16).toString('hex');
  const user = {
    id: uid(),
    username,
    salt,
    pass: hashPassword(password, salt),
    nickname,
    avatar: avatar || '',
    color: color || 0,
    title: '',
    coins: 0,
    isAdmin: false,
    items: [],
    paySalt: '',
    payPass: '',
    createdAt: now(),
  };
  db.users[user.id] = user;
  return user;
}

// ---------------------------------------------------------------- 文件

const MIME_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'application/zip': '.zip',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'video/mp4': '.mp4',
};

const EXT_MIME = {};
Object.keys(MIME_EXT).forEach((m) => { EXT_MIME[MIME_EXT[m]] = m; });
EXT_MIME['.jpeg'] = 'image/jpeg';
EXT_MIME['.heic'] = 'image/heic';
EXT_MIME['.mov'] = 'video/quicktime';
EXT_MIME['.bin'] = 'application/octet-stream';

function extFor(mime, name) {
  if (MIME_EXT[mime]) return MIME_EXT[mime];
  const ext = path.extname(String(name || '')).toLowerCase();
  if (ext && EXT_MIME[ext]) return ext;
  return '.bin';
}

function saveFile(base64, mime, originalName) {
  const buffer = Buffer.from(base64, 'base64');
  const name = uid() + extFor(mime, originalName);
  fs.writeFileSync(path.join(FILES_DIR, name), buffer);
  return { name, size: buffer.length, url: '/files/' + name };
}

// ---------------------------------------------------------------- 会话

function directConversation(a, b) {
  const found = Object.values(db.conversations).find(
    (c) => c.kind === 'private' && c.memberIds.length === 2 &&
      c.memberIds.includes(a) && c.memberIds.includes(b)
  );
  if (found) return found;
  const conv = {
    id: uid(), kind: 'private', name: '', ownerId: a,
    memberIds: [a, b], createdAt: now(),
  };
  db.conversations[conv.id] = conv;
  db.messages[conv.id] = [];
  save();
  return conv;
}

function officialGroup() {
  let group = Object.values(db.conversations).find((c) => c.kind === 'group' && c.official);
  if (group) return group;
  const admin = findUserByName('admin');
  group = {
    id: uid(), kind: 'group', name: '官方公告', avatar: '', official: true,
    ownerId: admin ? admin.id : '', memberIds: admin ? [admin.id] : [],
    createdAt: now(),
  };
  db.conversations[group.id] = group;
  db.messages[group.id] = [];
  save();
  return group;
}

function addMessage(conv, sender, payload) {
  const message = {
    id: uid(),
    conversationId: conv.id,
    senderId: sender.id,
    senderName: sender.nickname,
    senderAvatar: sender.avatar || '',
    senderTitle: sender.title || '',
    kind: payload.kind || 'text',
    text: payload.text || '',
    url: payload.url || '',
    name: payload.name || '',
    size: payload.size || 0,
    amount: payload.amount || 0,
    toUserId: payload.toUserId || '',
    toName: payload.toName || '',
    packetId: payload.packetId || '',
    packetTotal: payload.packetTotal || 0,
    packetCount: payload.packetCount || 0,
    packetClaimed: payload.packetClaimed || 0,
    packetTarget: payload.packetTarget || '',
    packetTargetId: payload.packetTargetId || '',
    packetClaimedBy: payload.packetClaimedBy || [],
    deleted: false,
    createdAt: now(),
  };
  if (!db.messages[conv.id]) db.messages[conv.id] = [];
  db.messages[conv.id].push(message);
  save();
  broadcast(conv.memberIds, { type: 'message', message, conversationId: conv.id });
  return message;
}

function officialTell(user, text) {
  const admin = findUserByName('admin');
  if (!admin) return;
  const conv = directConversation(admin.id, user.id);
  addMessage(conv, admin, { kind: 'system', text });
}

function convView(conv, viewerId) {
  const members = conv.memberIds.map((id) => pub(db.users[id])).filter(Boolean);
  const msgs = db.messages[conv.id] || [];
  const last = msgs[msgs.length - 1];
  let title = conv.name || '对话';
  let avatar = conv.avatar || '';
  if (conv.kind === 'private') {
    const other = members.find((m) => m.id !== viewerId) || members[0];
    title = other ? other.nickname : '对话';
    avatar = other ? other.avatar : '';
  }
  let lastText = '';
  if (last) {
    if (last.deleted) lastText = '消息已删除';
    else if (last.kind === 'image') lastText = '[图片]';
    else if (last.kind === 'file') lastText = '[文件] ' + (last.name || '');
    else lastText = last.text;
  }
  return {
    id: conv.id, kind: conv.kind, title, avatar, members,
    lastText, lastAt: last ? last.createdAt : conv.createdAt,
  };
}

// ---------------------------------------------------------------- WebSocket

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const sockets = new Map();

function sendFrame(client, text) {
  const payload = Buffer.from(text);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81; header[1] = 126; header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2);
  }
  if (client.socket.writable) client.socket.write(Buffer.concat([header, payload]));
}

function broadcast(userIds, payload) {
  const data = JSON.stringify(payload);
  userIds.forEach((id) => {
    const set = sockets.get(id);
    if (!set) return;
    set.forEach((client) => sendFrame(client, data));
  });
}

function handleOpcode(client, opcode, payload) {
  if (opcode === 0x8) { client.socket.end(); return; }
  if (opcode === 0x9) {
    if (client.socket.writable) client.socket.write(Buffer.from([0x8a, 0]));
    return;
  }
  if (opcode === 0x1) {
    const text = payload.toString('utf8');
    if (text === 'ping') sendFrame(client, JSON.stringify({ type: 'pong' }));
  }
}

function parseFrames(client, chunk) {
  client.buf = client.buf ? Buffer.concat([client.buf, chunk]) : chunk;
  for (;;) {
    const buf = client.buf;
    if (buf.length < 2) return;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < 4) return;
      len = buf.readUInt16BE(2); offset = 4;
    } else if (len === 127) {
      if (buf.length < 10) return;
      len = Number(buf.readBigUInt64BE(2)); offset = 10;
    }
    const maskLen = masked ? 4 : 0;
    if (buf.length < offset + maskLen + len) return;
    let payload = buf.subarray(offset + maskLen, offset + maskLen + len);
    if (masked) {
      const mask = buf.subarray(offset, offset + 4);
      const out = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i % 4];
      payload = out;
    }
    client.buf = buf.subarray(offset + maskLen + len);
    handleOpcode(client, opcode, payload);
  }
}

// ---------------------------------------------------------------- 限流

const hits = new Map();
function limited(key, max, windowMs) {
  const t = now();
  const arr = (hits.get(key) || []).filter((x) => t - x < windowMs);
  arr.push(t);
  hits.set(key, arr);
  return arr.length > max;
}

// ---------------------------------------------------------------- 代理缓存

const proxyCache = new Map();   // key -> { at, type, body, disposition }
const CACHE_TTL = 10 * 60 * 1000;
const CACHE_MAX = 150;

function cacheGet(key) {
  const hit = proxyCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL) { proxyCache.delete(key); return null; }
  return hit;
}

function cachePut(key, value) {
  if (proxyCache.size >= CACHE_MAX) {
    const first = proxyCache.keys().next().value;
    if (first) proxyCache.delete(first);
  }
  proxyCache.set(key, { ...value, at: Date.now() });
}

// ---------------------------------------------------------------- 路由

const routes = [];
function route(method, pattern, handler, opts) {
  routes.push({
    method,
    parts: pattern.split('/').filter(Boolean),
    handler,
    auth: (opts && opts.auth) || false,
    admin: (opts && opts.admin) || false,
  });
}

function matchRoute(method, pathname) {
  const parts = pathname.split('/').filter(Boolean);
  for (const r of routes) {
    if (r.method !== method) continue;
    if (r.parts.length !== parts.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < r.parts.length; i++) {
      const p = r.parts[i];
      if (p.startsWith(':')) params[p.slice(1)] = decodeURIComponent(parts[i]);
      else if (p !== parts[i]) { ok = false; break; }
    }
    if (ok) return { route: r, params };
  }
  return null;
}

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

// ---------------------------------------------------------------- 接口

route('GET', '/api/health', () => ({ body: { ok: true, name: 'chat-server', time: now() } }));

route('POST', '/api/captcha', (ctx) => {
  if (limited('captcha:' + ctx.ip, 30, 60 * 1000)) {
    return { status: 429, body: { error: '请求太频繁，等一分钟再试' } };
  }
  const id = uid();
  const { code, png } = makeCaptcha();
  db.captchas[id] = { code, exp: now() + 3 * 60 * 1000 };
  save();
  return { body: { id, image: png.toString('base64') } };
});

route('POST', '/api/register', (ctx) => {
  if (limited('register:' + ctx.ip, 10, 10 * 60 * 1000)) {
    return { status: 429, body: { error: '注册太频繁，稍后再试' } };
  }
  const b = ctx.body || {};
  const uname = String(b.username || '').trim();
  const pass = String(b.password || '');
  const nick = String(b.nickname || '').trim() || uname;

  const cap = db.captchas[b.captchaId];
  if (!cap || cap.exp < now()) {
    if (b.captchaId) delete db.captchas[b.captchaId];
    return { status: 400, body: { error: '验证码已过期，点一下图片换一张' } };
  }
  if (String(b.captcha || '').trim() !== cap.code) {
    return { status: 400, body: { error: '验证码不对' } };
  }
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(uname)) {
    return { status: 400, body: { error: '用户名要 3-20 位，只能用字母、数字、下划线' } };
  }
  if (pass.length < 6) return { status: 400, body: { error: '密码至少 6 位' } };
  if (nick.length > 12) return { status: 400, body: { error: '昵称最多 12 个字' } };
  if (findUserByName(uname)) return { status: 400, body: { error: '这个用户名已经被注册了' } };

  delete db.captchas[b.captchaId];

  const user = createUser(uname, pass, nick, '', Number(b.color) || 0);
  const group = officialGroup();
  if (!group.memberIds.includes(user.id)) group.memberIds.push(user.id);

  const token = crypto.randomBytes(24).toString('hex');
  db.tokens[token] = user.id;
  save();

  const admin = findUserByName('admin');
  addMessage(group, admin || user, {
    kind: 'system',
    text: '欢迎 ' + nick + ' 加入。称号和金币由玄谈官方发放，有问题可以直接私信。',
  });

  return { body: { token, user: pub(user) } };
});

route('POST', '/api/login', (ctx) => {
  if (limited('login:' + ctx.ip, 20, 5 * 60 * 1000)) {
    return { status: 429, body: { error: '尝试次数太多，过几分钟再试' } };
  }
  const b = ctx.body || {};
  const user = findUserByName(b.username);
  if (!user) return { status: 400, body: { error: '用户名或密码不对' } };
  const hash = hashPassword(String(b.password || ''), user.salt);
  const a = Buffer.from(hash, 'hex');
  const c = Buffer.from(user.pass, 'hex');
  if (a.length !== c.length || !crypto.timingSafeEqual(a, c)) {
    return { status: 400, body: { error: '用户名或密码不对' } };
  }
  const token = crypto.randomBytes(24).toString('hex');
  db.tokens[token] = user.id;   // token 不过期，服务端不重启就一直有效
  save();
  return { body: { token, user: pub(user) } };
});

route('POST', '/api/logout', (ctx) => {
  delete db.tokens[ctx.token];
  save();
  return { body: { ok: true } };
}, { auth: true });

route('GET', '/api/me', (ctx) => ({ body: pub(ctx.user) }), { auth: true });

route('PATCH', '/api/me', (ctx) => {
  const b = ctx.body || {};
  if (b.nickname !== undefined) {
    const nick = String(b.nickname).trim();
    if (!nick || nick.length > 12) return { status: 400, body: { error: '昵称要 1-12 个字' } };
    ctx.user.nickname = nick;
  }
  if (b.avatarData) {
    const buf = Buffer.from(String(b.avatarData), 'base64');
    if (buf.length > MAX_AVATAR) {
      return { status: 400, body: { error: '头像压缩后还是超过 120KB' } };
    }
    const saved = saveFile(String(b.avatarData), String(b.avatarMime || 'image/jpeg'), 'avatar.jpg');
    ctx.user.avatar = saved.url;
  }
  if (b.color !== undefined) ctx.user.color = Number(b.color) || 0;
  save();
  broadcast([ctx.user.id], { type: 'user', user: pub(ctx.user) });
  return { body: pub(ctx.user) };
}, { auth: true });

route('POST', '/api/password', (ctx) => {
  const b = ctx.body || {};
  const oldHash = hashPassword(String(b.oldPassword || ''), ctx.user.salt);
  if (oldHash !== ctx.user.pass) return { status: 400, body: { error: '原密码不对' } };
  const np = String(b.newPassword || '');
  if (np.length < 6) return { status: 400, body: { error: '新密码至少 6 位' } };
  ctx.user.salt = crypto.randomBytes(16).toString('hex');
  ctx.user.pass = hashPassword(np, ctx.user.salt);
  save();
  return { body: { ok: true } };
}, { auth: true });

route('GET', '/api/users', (ctx) => {
  const q = String(ctx.query.get('q') || '').trim().toLowerCase();
  const list = Object.values(db.users)
    .filter((u) => u.id !== ctx.user.id)
    .filter((u) => !q || u.nickname.toLowerCase().includes(q) || u.username.toLowerCase().includes(q))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 50)
    .map(pub);
  return { body: list };
}, { auth: true });

route('GET', '/api/conversations', (ctx) => {
  const list = Object.values(db.conversations)
    .filter((c) => c.memberIds.includes(ctx.user.id))
    .map((c) => convView(c, ctx.user.id))
    .sort((a, b) => b.lastAt - a.lastAt);
  return { body: list };
}, { auth: true });

route('POST', '/api/conversations/direct', (ctx) => {
  const other = db.users[String((ctx.body || {}).userId || '')];
  if (!other) return { status: 404, body: { error: '找不到这个用户' } };
  const conv = directConversation(ctx.user.id, other.id);
  save();
  return { body: convView(conv, ctx.user.id) };
}, { auth: true });

route('POST', '/api/conversations/group', (ctx) => {
  const b = ctx.body || {};
  const groupName = String(b.name || '').trim();
  if (!groupName || groupName.length > 20) {
    return { status: 400, body: { error: '群名要 1-20 个字' } };
  }
  const ids = new Set([ctx.user.id]);
  (Array.isArray(b.memberIds) ? b.memberIds : []).forEach((id) => {
    if (db.users[id]) ids.add(id);
  });
  if (ids.size < 2) return { status: 400, body: { error: '至少选一个成员' } };
  const conv = {
    id: uid(), kind: 'group', name: groupName, avatar: '',
    ownerId: ctx.user.id, memberIds: Array.from(ids), createdAt: now(),
  };
  db.conversations[conv.id] = conv;
  db.messages[conv.id] = [];
  addMessage(conv, ctx.user, { kind: 'system', text: ctx.user.nickname + ' 创建了群聊「' + groupName + '」' });
  return { body: convView(conv, ctx.user.id) };
}, { auth: true });

route('POST', '/api/conversations/:id/members', (ctx) => {
  const conv = db.conversations[ctx.params.id];
  if (!conv || !conv.memberIds.includes(ctx.user.id)) {
    return { status: 404, body: { error: '会话不存在' } };
  }
  if (conv.kind !== 'group') return { status: 400, body: { error: '私聊不能加人' } };
  (Array.isArray((ctx.body || {}).memberIds) ? ctx.body.memberIds : []).forEach((id) => {
    if (db.users[id] && !conv.memberIds.includes(id)) conv.memberIds.push(id);
  });
  save();
  return { body: convView(conv, ctx.user.id) };
}, { auth: true });

route('GET', '/api/conversations/:id/messages', (ctx) => {
  const conv = db.conversations[ctx.params.id];
  if (!conv || !conv.memberIds.includes(ctx.user.id)) {
    return { status: 404, body: { error: '会话不存在' } };
  }
  return { body: (db.messages[conv.id] || []).slice(-300) };
}, { auth: true });

route('POST', '/api/conversations/:id/messages', (ctx) => {
  const conv = db.conversations[ctx.params.id];
  if (!conv || !conv.memberIds.includes(ctx.user.id)) {
    return { status: 403, body: { error: '你不在这个会话里' } };
  }
  const b = ctx.body || {};
  const kind = String(b.kind || 'text');
  const text = String(b.text || '').trim();
  if (kind === 'text' || kind === 'system') {
    if (!text) return { status: 400, body: { error: '消息不能为空' } };
    if (text.length > 2000) return { status: 400, body: { error: '消息太长了' } };
    return { body: addMessage(conv, ctx.user, { kind: 'text', text }) };
  }
  if (kind === 'image') {
    if (!b.data) return { status: 400, body: { error: '没有收到图片' } };
    const size = Buffer.byteLength(String(b.data), 'base64');
    if (size > MAX_IMAGE) return { status: 400, body: { error: '图片太大了，客户端应该先压缩到 80KB' } };
    const saved = saveFile(String(b.data), String(b.mime || 'image/jpeg'), 'image.jpg');
    return { body: addMessage(conv, ctx.user, { kind: 'image', url: saved.url, size: saved.size, text: text }) };
  }
  if (kind === 'file') {
    if (!b.data) return { status: 400, body: { error: '没有收到文件' } };
    const size = Number(b.size) || Buffer.byteLength(String(b.data), 'base64');
    if (size > MAX_FILE) return { status: 400, body: { error: '文件不能超过 1MB' } };
    const saved = saveFile(String(b.data), String(b.mime || 'application/octet-stream'), String(b.name || 'file'));
    return { body: addMessage(conv, ctx.user, { kind: 'file', url: saved.url, name: String(b.name || '文件').slice(0, 80), size: saved.size }) };
  }
  return { status: 400, body: { error: '不支持的消息类型' } };
}, { auth: true });

// 双向删除：发送者或官方可以撤回，双方都看不到原文
route('POST', '/api/messages/:id/delete', (ctx) => {
  const messageId = ctx.params.id;
  let conv = null;
  let message = null;
  for (const c of Object.values(db.conversations)) {
    if (!c.memberIds.includes(ctx.user.id)) continue;
    const list = db.messages[c.id] || [];
    const found = list.find((m) => m.id === messageId);
    if (found) { conv = c; message = found; break; }
  }
  if (!message) return { status: 404, body: { error: '消息不存在' } };
  if (message.senderId !== ctx.user.id && !ctx.user.isAdmin) {
    return { status: 403, body: { error: '只能删除自己发的消息' } };
  }
  message.deleted = true;
  message.text = '';
  message.url = '';
  message.name = '';
  message.size = 0;
  save();
  broadcast(conv.memberIds, { type: 'deleted', conversationId: conv.id, messageId });
  return { body: message };
}, { auth: true });

// 官方：称号与金币

route('GET', '/api/admin/users', (ctx) => {
  const q = String(ctx.query.get('q') || '').trim().toLowerCase();
  const list = Object.values(db.users)
    .filter((u) => !q || u.nickname.toLowerCase().includes(q) || u.username.toLowerCase().includes(q))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 100)
    .map(pub);
  return { body: list };
}, { auth: true, admin: true });

route('POST', '/api/admin/title', (ctx) => {
  const b = ctx.body || {};
  const user = db.users[b.userId];
  if (!user) return { status: 404, body: { error: '找不到这个用户' } };
  const t = String(b.title || '').trim();
  if (t.length > 12) return { status: 400, body: { error: '称号最多 12 个字' } };
  user.title = t;
  save();
  if (t) officialTell(user, '官方给你授予了称号「' + t + '」');
  broadcast([user.id], { type: 'user', user: pub(user) });
  return { body: pub(user) };
}, { auth: true, admin: true });

route('POST', '/api/admin/coins', (ctx) => {
  const b = ctx.body || {};
  const user = db.users[b.userId];
  if (!user) return { status: 404, body: { error: '找不到这个用户' } };
  const delta = Math.round(Number(b.amount) || 0);
  if (!delta) return { status: 400, body: { error: '数量不能是 0' } };
  user.coins = Math.max(0, (user.coins || 0) + delta);
  save();
  const verb = delta > 0 ? '发放了 ' + delta + ' 金币' : '收回了 ' + Math.abs(delta) + ' 金币';
  officialTell(user, '官方给你' + verb + '，当前余额 ' + user.coins);
  broadcast([user.id], { type: 'user', user: pub(user) });
  return { body: pub(user) };
}, { auth: true, admin: true });

// ---------------------------------------------------------------- 支付密码 / 转账

route('POST', '/api/paypass', (ctx) => {
  const pass = String((ctx.body || {}).pass || '');
  if (!/^\d{6}$/.test(pass)) return { status: 400, body: { error: '支付密码要 6 位数字' } };
  const salt = crypto.randomBytes(16).toString('hex');
  ctx.user.paySalt = salt;
  ctx.user.payPass = hashPassword(pass, salt);
  save();
  return { body: { ok: true, user: pub(ctx.user) } };
}, { auth: true });

function checkPayPass(user, pass) {
  if (!user.payPass) return '先设置支付密码';
  if (hashPassword(String(pass || ''), user.paySalt) !== user.payPass) return '支付密码不对';
  return '';
}

// 私信转账：金币从我转给对方，扣支付密码
route('POST', '/api/transfer', (ctx) => {
  const b = ctx.body || {};
  const amount = Math.round(Number(b.amount) || 0);
  const to = db.users[String(b.toUserId || '')];
  if (!to) return { status: 404, body: { error: '找不到这个用户' } };
  if (to.id === ctx.user.id) return { status: 400, body: { error: '不能转给自己' } };
  if (amount <= 0) return { status: 400, body: { error: '金额要大于 0' } };
  const bad = checkPayPass(ctx.user, b.pass);
  if (bad) return { status: 400, body: { error: bad } };
  if ((ctx.user.coins || 0) < amount) {
    return { status: 400, body: { error: '金币不够，当前 ' + (ctx.user.coins || 0) } };
  }
  ctx.user.coins -= amount;
  to.coins = (to.coins || 0) + amount;
  const conv = directConversation(ctx.user.id, to.id);
  const message = addMessage(conv, ctx.user, {
    kind: 'transfer', amount, toUserId: to.id, toName: to.nickname,
    text: '转账 ' + amount + ' 金币',
  });
  save();
  broadcast([to.id], { type: 'user', user: pub(to) });
  broadcast([ctx.user.id], { type: 'user', user: pub(ctx.user) });
  return { body: { message, me: pub(ctx.user), to: pub(to) } };
}, { auth: true });

// ---------------------------------------------------------------- 红包

route('POST', '/api/conversations/:id/redpacket', (ctx) => {
  const conv = db.conversations[ctx.params.id];
  if (!conv || !conv.memberIds.includes(ctx.user.id)) {
    return { status: 403, body: { error: '你不在这个会话里' } };
  }
  const b = ctx.body || {};
  let total = Math.round(Number(b.total) || 0);
  let count = Math.round(Number(b.count) || 0);
  const targetId = String(b.targetUserId || '');
  let target = null;
  if (targetId) {
    target = db.users[targetId];
    if (!target || !conv.memberIds.includes(targetId)) {
      return { status: 400, body: { error: '这个人不在会话里' } };
    }
    count = 1;
  }
  if (total <= 0) return { status: 400, body: { error: '总金额要大于 0' } };
  if (count < 1) return { status: 400, body: { error: '份数至少 1 份' } };
  if (total < count) return { status: 400, body: { error: '每份至少 1 金币' } };
  if ((ctx.user.coins || 0) < total) {
    return { status: 400, body: { error: '金币不够，当前 ' + (ctx.user.coins || 0) } };
  }
  ctx.user.coins -= total;
  const packet = {
    id: uid(), convId: conv.id, senderId: ctx.user.id,
    total, count, targetUserId: target ? target.id : '',
    claimed: [], messageId: '', createdAt: now(),
  };
  const message = addMessage(conv, ctx.user, {
    kind: 'redpacket',
    text: target ? ('发给 ' + target.nickname + ' 的红包') : '拼手气红包',
    packetId: packet.id, packetTotal: total, packetCount: count, packetClaimed: 0,
    packetTarget: target ? target.nickname : '', packetTargetId: target ? target.id : '',
  });
  packet.messageId = message.id;
  db.redpackets[packet.id] = packet;
  save();
  broadcast([ctx.user.id], { type: 'user', user: pub(ctx.user) });
  return { body: { message, me: pub(ctx.user) } };
}, { auth: true });

route('POST', '/api/redpackets/:id/claim', (ctx) => {
  const packet = db.redpackets[ctx.params.id];
  if (!packet) return { status: 404, body: { error: '红包不存在' } };
  const conv = db.conversations[packet.convId];
  if (!conv || !conv.memberIds.includes(ctx.user.id)) {
    return { status: 403, body: { error: '你不在这个会话里' } };
  }
  if (packet.targetUserId && packet.targetUserId !== ctx.user.id) {
    return { status: 403, body: { error: '这个红包是发给别人的' } };
  }
  if (packet.claimed.some((c) => c.userId === ctx.user.id)) {
    return { status: 400, body: { error: '你已经领过了' } };
  }
  if (packet.claimed.length >= packet.count) {
    return { status: 400, body: { error: '红包已经领完了' } };
  }
  const left = packet.count - packet.claimed.length;
  const gotSoFar = packet.claimed.reduce((sum, c) => sum + c.amount, 0);
  const share = left === 1 ? packet.total - gotSoFar : Math.floor(packet.total / packet.count);
  packet.claimed.push({
    userId: ctx.user.id, nickname: ctx.user.nickname, amount: share, at: now(),
  });
  ctx.user.coins = (ctx.user.coins || 0) + share;
  const list = db.messages[conv.id] || [];
  const msg = list.find((m) => m.id === packet.messageId);
  if (msg) {
    msg.packetClaimed = packet.claimed.length;
    msg.packetClaimedBy = packet.claimed.map((c) => c.userId);
  }
  save();
  if (msg) broadcast(conv.memberIds, { type: 'message_update', conversationId: conv.id, message: msg });
  broadcast([ctx.user.id], { type: 'user', user: pub(ctx.user) });
  return {
    body: {
      amount: share, coins: ctx.user.coins || 0,
      claimed: packet.claimed.length, count: packet.count,
      message: msg || null,
    },
  };
}, { auth: true });

// ---------------------------------------------------------------- 商店

const SHOP = [
  { id: 'title_newbie', type: 'title', value: '新人', name: '称号 · 新人', desc: '低调起步', price: 200 },
  { id: 'title_active', type: 'title', value: '活跃', name: '称号 · 活跃', desc: '常在线的意思', price: 800 },
  { id: 'title_vip', type: 'title', value: '贵宾', name: '称号 · 贵宾', desc: '金色徽章挂在名字旁', price: 2000 },
  { id: 'title_elder', type: 'title', value: '元老', name: '称号 · 元老', desc: '老资格', price: 5000 },
  { id: 'title_boss', type: 'title', value: '大佬', name: '称号 · 大佬', desc: '一看就不好惹', price: 12000 },
  { id: 'title_gold', type: 'title', value: '黄金会员', name: '称号 · 黄金会员', desc: '黑金最靓的那个', price: 30000 },
  {
    id: 'ai_chat', type: 'unlock', name: 'AI 助手', desc: '兑换后通讯录里出现 AI 助手，可以随便聊',
    price: 6000,
  },
  {
    id: 'ai_code', type: 'unlock', name: 'AI 写代码', desc: '让 AI 助手帮你写代码、改代码',
    price: 20000, requires: 'ai_chat',
  },
];

route('GET', '/api/shop', (ctx) => {
  const items = (ctx.user.items || []);
  return {
    body: {
      coins: ctx.user.coins || 0,
      items: SHOP.map((it) => ({ ...it, owned: items.includes(it.id) })),
    },
  };
}, { auth: true });

route('POST', '/api/shop/buy', (ctx) => {
  const id = String((ctx.body || {}).itemId || '');
  const item = SHOP.find((x) => x.id === id);
  if (!item) return { status: 404, body: { error: '没有这个商品' } };
  const items = ctx.user.items || (ctx.user.items = []);
  if (items.includes(item.id)) return { status: 400, body: { error: '你已经有了' } };
  if (item.type === 'title' && ctx.user.title === item.value) {
    return { status: 400, body: { error: '你现在挂的就是这个称号' } };
  }
  if (item.requires && !items.includes(item.requires)) {
    return { status: 400, body: { error: '得先兑换 AI 助手' } };
  }
  if ((ctx.user.coins || 0) < item.price) {
    return { status: 400, body: { error: '金币不够，还差 ' + (item.price - (ctx.user.coins || 0)) } };
  }
  ctx.user.coins -= item.price;
  if (item.type === 'title') {
    ctx.user.title = item.value;
  } else {
    items.push(item.id);
  }
  save();
  broadcast([ctx.user.id], { type: 'user', user: pub(ctx.user) });
  return { body: { ok: true, user: pub(ctx.user) } };
}, { auth: true });

// ---------------------------------------------------------------- AI（DeepSeek）

route('GET', '/api/ai/status', (ctx) => ({
  body: {
    enabled: !!db.aiConfig.token,
    model: db.aiConfig.model || 'deepseek-chat',
    canChat: (ctx.user.items || []).includes('ai_chat'),
    canCode: (ctx.user.items || []).includes('ai_code'),
  },
}), { auth: true });

route('GET', '/api/admin/ai', (ctx) => ({
  body: {
    enabled: !!db.aiConfig.token,
    model: db.aiConfig.model || 'deepseek-chat',
    keyTail: db.aiConfig.token ? db.aiConfig.token.slice(-4) : '',
  },
}), { auth: true, admin: true });

route('POST', '/api/admin/ai', (ctx) => {
  const b = ctx.body || {};
  const token = String(b.token || '').trim();
  const model = String(b.model || '').trim();
  if (token) {
    if (!/^sk-[A-Za-z0-9]{10,}/.test(token)) {
      return { status: 400, body: { error: '这不像 DeepSeek 的 key，一般以 sk- 开头' } };
    }
    db.aiConfig.token = token;
  }
  if (model) db.aiConfig.model = model;
  if (b.clear === true) db.aiConfig.token = '';
  save();
  return { body: { ok: true, enabled: !!db.aiConfig.token, model: db.aiConfig.model } };
}, { auth: true, admin: true });

route('POST', '/api/ai/chat', async (ctx) => {
  if (!db.aiConfig.token) {
    return { status: 400, body: { error: '官方还没配置 AI，请让主账号在「我 → AI 设置」里填 DeepSeek 的 key' } };
  }
  const items = ctx.user.items || [];
  if (!items.includes('ai_chat')) {
    return { status: 403, body: { error: '还没兑换 AI 助手，去商店换一个' } };
  }
  const canCode = items.includes('ai_code');
  const incoming = Array.isArray((ctx.body || {}).messages) ? ctx.body.messages : [];
  if (!incoming.length) return { status: 400, body: { error: '没有内容' } };
  const cleaned = incoming.slice(-20).map((m) => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: String(m.content || '').slice(0, 8000),
  }));
  const system = canCode
    ? '你是玄谈 App 里的 AI 助手，用简体中文回答。你既能正常聊天，也能写代码：写代码时给出完整可运行的文件或片段，说明放哪里、怎么跑，不要省略关键部分。'
    : '你是玄谈 App 里的 AI 助手，用简体中文回答。只做日常聊天和解释，不写代码；如果用户要写代码，告诉他去商店兑换「AI 写代码」。';
  let res;
  try {
    res = await fetch((db.aiConfig.baseUrl || 'https://api.deepseek.com') + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + db.aiConfig.token,
      },
      body: JSON.stringify({
        model: db.aiConfig.model || 'deepseek-chat',
        messages: [{ role: 'system', content: system }, ...cleaned],
        temperature: 0.7,
        stream: false,
      }),
    });
  } catch (e) {
    return { status: 502, body: { error: '连不上 DeepSeek：' + e.message } };
  }
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { data = null; }
  if (!res.ok || !data) {
    const msg = (data && data.error && data.error.message) || ('HTTP ' + res.status);
    return { status: 502, body: { error: 'DeepSeek 返回错误：' + msg } };
  }
  const reply = (((data.choices || [])[0] || {}).message || {}).content || '';
  return { body: { reply: String(reply).trim(), model: data.model || db.aiConfig.model } };
}, { auth: true });

// ---------------------------------------------------------------- 浏览器代理

const BLOCK_HOSTS = [
  'localhost', '127.', '0.0.0.0', '10.', '192.168.', '169.254.',
  '172.16.', '172.17.', '172.18.', '172.19.', '172.2', '172.30.', '172.31.',
  '[::1]', '::1',
];

function proxyBlocked(host) {
  const h = String(host || '').toLowerCase();
  if (!h) return true;
  if (h.endsWith('.local') || h.endsWith('.internal')) return true;
  return BLOCK_HOSTS.some((b) => h.startsWith(b) || h === b);
}

function proxyEncode(url, token) {
  return '/api/proxy?t=' + encodeURIComponent(token) + '&url=' + encodeURIComponent(url);
}

function transformHtml(html, base, token, opts) {
  let out = html;
  if (!opts.js) {
    out = out.replace(/<script[\s\S]*?<\/script>/gi, '');
    out = out.replace(/<noscript[\s\S]*?<\/noscript>/gi, '');
    out = out.replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
    out = out.replace(/<link[^>]+rel=["']?(?:preload|prefetch|dns-prefetch|preconnect)["']?[^>]*>/gi, '');
  }
  if (opts.noimg) {
    out = out.replace(/<picture[\s\S]*?<\/picture>/gi, '');
    out = out.replace(/<img[^>]*>/gi, '');
    out = out.replace(/<svg[\s\S]*?<\/svg>/gi, '');
  }
  return absolutize(out, base, token);
}

function absolutize(html, base, token) {
  return html.replace(/(\b(?:href|src|action|poster)\s*=\s*)("([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (m, head, quoted, dq, sq, bare) => {
      let value;
      let q;
      if (dq !== undefined) { value = dq; q = '"'; }
      else if (sq !== undefined) { value = sq; q = "'"; }
      else { value = bare; q = '"'; }
      const v = String(value).trim();
      if (!v || v.startsWith('#') || v.startsWith('data:') || v.startsWith('javascript:') ||
          v.startsWith('blob:') || v.startsWith('mailto:') || v.startsWith('tel:')) {
        return m;
      }
      let abs;
      try { abs = new URL(v, base).toString(); } catch (e) { return m; }
      if (!/^https?:/i.test(abs)) return m;
      return head + q + proxyEncode(abs, token) + q;
    });
}
route('GET', '/api/proxy', async (ctx) => {
  const res = ctx.res;
  const fail = (status, text) => {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('<html><body style="font-family:-apple-system;padding:24px;color:#333">' +
      '<h3 style="margin:0 0 8px">打不开这个页面</h3><p style="color:#666;font-size:14px">' +
      text + '</p></body></html>');
    return { raw: true };
  };

  const token = ctx.query.get('t') || '';
  if (!db.tokens[token]) return fail(401, '登录已失效，回 App 里重新登录再试');

  const noimg = ctx.query.get('noimg') === '1';
  const keepJs = ctx.query.get('js') === '1';
  const target = String(ctx.query.get('url') || '').trim();
  if (!target) return fail(400, '没有给地址');
  let parsed;
  try { parsed = new URL(target); } catch (e) { return fail(400, '地址不对'); }
  if (!/^https?:$/.test(parsed.protocol)) return fail(400, '只支持 http / https');
  if (proxyBlocked(parsed.hostname)) return fail(403, '这个地址不允许访问');

  const cacheKey = target + '|img:' + (noimg ? 0 : 1) + '|js:' + (keepJs ? 1 : 0);
  const cached = cacheGet(cacheKey);
  if (cached) {
    const st = cached.status || 200;
    const headers = {
      'Content-Type': cached.type,
      'Content-Length': cached.body.length,
      'Cache-Control': cached.cacheControl || 'public, max-age=3600',
      'Access-Control-Allow-Origin': '*',
    };
    if (cached.disposition) headers['Content-Disposition'] = cached.disposition;
    res.writeHead(st, headers);
    res.end(cached.body);
    return { raw: true };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  let upstream;
  try {
    upstream = await fetch(parsed.toString(), {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/*;q=0.8,*/*;q=0.5',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
    });
  } catch (e) {
    clearTimeout(timer);
    return fail(502, e.name === 'AbortError' ? '对方网站 15 秒没响应，可能太远或太慢' : ('连不上对方网站：' + e.message));
  }
  clearTimeout(timer);

  const type = (upstream.headers.get('content-type') || 'application/octet-stream').toLowerCase();
  const isHtml = type.includes('text/html') || type.includes('application/xhtml');
  const isText = isHtml || type.includes('text/plain') || type.includes('application/json') ||
    type.includes('text/css') || type.includes('javascript') || type.includes('xml');

  let buf;
  try {
    buf = Buffer.from(await upstream.arrayBuffer());
  } catch (e) {
    return fail(502, '读取内容失败');
  }
  if (buf.length > 40 * 1024 * 1024) return fail(413, '这个文件太大了（超过 40MB）');

  const finalUrl = upstream.url || parsed.toString();
  if (isHtml) {
    const html = transformHtml(buf.toString('utf8'), finalUrl, token, { noimg, js: keepJs });
    const out = Buffer.from(html, 'utf8');
    res.writeHead(upstream.status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': out.length,
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(out);
    cachePut(cacheKey, {
      status: upstream.status,
      type: 'text/html; charset=utf-8',
      body: out,
      cacheControl: 'no-store',
    });
    return { raw: true };
  }

  const headers = {
    'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  };
  const isImage = type.startsWith('image/');
  const isMedia = type.startsWith('video/') || type.startsWith('audio/');
  if (!isText && !isImage && !isMedia) {
    const name = decodeURIComponent(parsed.pathname.split('/').pop() || 'download');
    headers['Content-Disposition'] = 'attachment; filename="' + name.replace(/["\\]/g, '') + '"';
  }
  headers['Cache-Control'] = 'public, max-age=86400';
  res.writeHead(upstream.status, headers);
  res.end(buf);
  cachePut(cacheKey, {
    status: upstream.status,
    type: headers['Content-Type'],
    body: buf,
    disposition: headers['Content-Disposition'] || '',
    cacheControl: 'public, max-age=86400',
  });
  return { raw: true };
}, { auth: false });

// ---------------------------------------------------------------- HTTP

function serveFile(req, res, name) {
  if (!/^[a-zA-Z0-9_.-]+$/.test(name)) {
    sendJson(res, 400, { error: '文件名不对' });
    return;
  }
  const filePath = path.join(FILES_DIR, name);
  if (!filePath.startsWith(FILES_DIR) || !fs.existsSync(filePath)) {
    sendJson(res, 404, { error: '文件不存在' });
    return;
  }
  const ext = path.extname(name).toLowerCase();
  const mime = EXT_MIME[ext] || 'application/octet-stream';
  const stat = fs.statSync(filePath);
  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': stat.size,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Access-Control-Allow-Origin': '*',
  });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization',
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,OPTIONS',
    });
    res.end();
    return;
  }

  // 静态文件
  if (req.method === 'GET' && url.pathname.startsWith('/files/')) {
    serveFile(req, res, url.pathname.slice('/files/'.length));
    return;
  }

  const found = matchRoute(req.method, url.pathname);
  if (!found) {
    sendJson(res, 404, { error: '没有这个接口' });
    return;
  }

  const ctx = {
    req, res, params: found.params, query: url.searchParams,
    ip: clientIp(req), body: {}, user: null, token: '',
  };

  try {
    if (req.method !== 'GET') ctx.body = await readBody(req);

    if (found.route.auth) {
      const header = req.headers.authorization || '';
      ctx.token = header.startsWith('Bearer ') ? header.slice(7) : '';
      const userId = db.tokens[ctx.token];
      const user = userId ? db.users[userId] : null;
      if (!user) { sendJson(res, 401, { error: '登录已失效，请重新登录' }); return; }
      ctx.user = user;
    }

    if (found.route.admin && !ctx.user.isAdmin) {
      sendJson(res, 403, { error: '只有官方账号可以这样操作' });
      return;
    }

    const result = (await found.route.handler(ctx)) || {};
    if (result.raw) return;
    sendJson(res, result.status || 200, result.body || {});
  } catch (e) {
    console.error('请求出错：', req.method, url.pathname, e.message);
    sendJson(res, 500, { error: e.message === 'too large' ? '内容太大了' : '服务器内部错误' });
  }
});

// ---------------------------------------------------------------- 启动

load();
if (!findUserByName('admin')) {
  const admin = createUser('admin', 'zhujun0909', '玄谈官方', '', 2);
  admin.isAdmin = true;
  admin.title = '官方';
  admin.coins = 999999;
  save();
  console.log('已创建官方账号 admin');
}
officialGroup();

setInterval(() => {
  const t = now();
  Object.keys(db.captchas).forEach((id) => {
    if (db.captchas[id].exp < t) delete db.captchas[id];
  });
}, 10 * 60 * 1000).unref();

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/ws') { socket.destroy(); return; }
  const token = url.searchParams.get('token') || '';
  const userId = db.tokens[token];
  if (!userId || !db.users[userId]) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const key = req.headers['sec-websocket-key'];
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );
  const client = { socket, userId, buf: null };
  if (!sockets.has(userId)) sockets.set(userId, new Set());
  sockets.get(userId).add(client);
  sendFrame(client, JSON.stringify({ type: 'ready' }));
  socket.on('data', (chunk) => {
    try { parseFrames(client, chunk); }
    catch (e) { console.error('ws 解析出错：', e.message); socket.destroy(); }
  });
  socket.on('error', () => {});
  socket.on('close', () => {
    const set = sockets.get(userId);
    if (set) { set.delete(client); if (!set.size) sockets.delete(userId); }
  });
});

const heartbeat = setInterval(() => {
  sockets.forEach((set) => set.forEach((client) => sendFrame(client, JSON.stringify({ type: 'ping' }))));
}, 30 * 1000);
heartbeat.unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log('玄谈服务器已启动：http://0.0.0.0:' + PORT);
  console.log('数据目录：' + DATA_DIR);
});
