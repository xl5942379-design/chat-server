/**
 * 聊天服务器 —— 注册/登录、私信、群聊、称号、金币。
 *
 * 纯 Node 实现，不需要 npm install，任何能跑 Node 18+ 的机器都能启动：
 *     node index.js
 * 端口用环境变量 PORT（默认 3000），数据存 ./data.json（可用 DATA_FILE 指定）。
 *
 * 官方账号首次启动自动创建：admin / zhujun0909
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { makeCaptcha } = require('./captcha');

const PORT = Number(process.env.PORT || 3000);
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

// ---------------------------------------------------------------- 数据

const db = {
  users: {},
  conversations: {},
  messages: {},
  tokens: {},
  captchas: {},
};

function load() {
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    ['users', 'conversations', 'messages', 'tokens', 'captchas'].forEach((k) => {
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

const hashPassword = (password, salt) =>
  crypto.scryptSync(password, salt, 32).toString('hex');

function pub(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    nickname: user.nickname,
    avatar: user.avatar,
    color: user.color,
    title: user.title || '',
    coins: user.coins || 0,
    isAdmin: !!user.isAdmin,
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
    avatar,
    color: color || 0,
    title: '',
    coins: 0,
    isAdmin: false,
    createdAt: now(),
  };
  db.users[user.id] = user;
  return user;
}

function directConversation(a, b) {
  const found = Object.values(db.conversations).find(
    (c) =>
      c.kind === 'private' &&
      c.memberIds.length === 2 &&
      c.memberIds.includes(a) &&
      c.memberIds.includes(b)
  );
  if (found) return found;
  const conv = {
    id: uid(),
    kind: 'private',
    name: '',
    ownerId: a,
    memberIds: [a, b],
    createdAt: now(),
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
    id: uid(),
    kind: 'group',
    name: '官方公告',
    avatar: '📢',
    official: true,
    ownerId: admin ? admin.id : '',
    memberIds: admin ? [admin.id] : [],
    createdAt: now(),
  };
  db.conversations[group.id] = group;
  db.messages[group.id] = [];
  save();
  return group;
}

function addMessage(conv, sender, text, kind) {
  const message = {
    id: uid(),
    conversationId: conv.id,
    senderId: sender.id,
    senderName: sender.nickname,
    senderAvatar: sender.avatar,
    senderTitle: sender.title || '',
    text,
    kind: kind || 'text',
    createdAt: now(),
  };
  if (!db.messages[conv.id]) db.messages[conv.id] = [];
  db.messages[conv.id].push(message);
  save();
  broadcast(conv.memberIds, { type: 'message', message, conversationId: conv.id });
  return message;
}

/** 官方给某人发一条系统消息（没有私聊就建一个）。 */
function officialTell(user, text) {
  const admin = findUserByName('admin');
  if (!admin) return;
  const conv = directConversation(admin.id, user.id);
  addMessage(conv, admin, text, 'system');
}

function convView(conv, viewerId) {
  const members = conv.memberIds.map((id) => pub(db.users[id])).filter(Boolean);
  const msgs = db.messages[conv.id] || [];
  const last = msgs[msgs.length - 1];
  let title = conv.name || '对话';
  let avatar = conv.avatar || '👥';
  if (conv.kind === 'private') {
    const other = members.find((m) => m.id !== viewerId) || members[0];
    title = other ? other.nickname : '对话';
    avatar = other ? other.avatar : '👤';
  }
  return {
    id: conv.id,
    kind: conv.kind,
    title,
    avatar,
    members,
    lastText: last ? last.text : '',
    lastAt: last ? last.createdAt : conv.createdAt,
  };
}

// ---------------------------------------------------------------- WebSocket（手写，不依赖 ws）

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const sockets = new Map(); // userId -> Set<{ socket }>

function sendFrame(client, text) {
  const payload = Buffer.from(text);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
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
  if (opcode === 0x8) {
    client.socket.end();
    return;
  }
  if (opcode === 0x9) {
    const pong = Buffer.from([0x8a, 0]);
    if (client.socket.writable) client.socket.write(pong);
    return;
  }
  // 文本帧：目前客户端不需要发东西，收到 ping 文本就回 pong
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
      len = buf.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (buf.length < 10) return;
      len = Number(buf.readBigUInt64BE(2));
      offset = 10;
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
      else if (p !== parts[i]) {
        ok = false;
        break;
      }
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
      if (size > 256 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(new Error('bad json'));
      }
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

route('GET', '/api/health', (ctx) => ({ body: { ok: true, name: 'chat-server', time: now() } }));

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
  if (!cap) return { status: 400, body: { error: '验证码已过期，点一下图片换一张' } };
  if (cap.exp < now()) {
    delete db.captchas[b.captchaId];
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

  const user = createUser(uname, pass, nick, String(b.avatar || '🐱').slice(0, 8), Number(b.color) || 0);
  const group = officialGroup();
  if (!group.memberIds.includes(user.id)) group.memberIds.push(user.id);

  const token = crypto.randomBytes(24).toString('hex');
  db.tokens[token] = user.id;
  save();

  const admin = findUserByName('admin');
  addMessage(
    group,
    admin || user,
    '欢迎 ' + nick + ' 加入。称号和金币由官方账号发放，有问题可以直接私信官方。',
    'system'
  );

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
  db.tokens[token] = user.id;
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
  if (b.avatar !== undefined) ctx.user.avatar = String(b.avatar).slice(0, 8);
  if (b.color !== undefined) ctx.user.color = Number(b.color) || 0;
  save();
  return { body: pub(ctx.user) };
}, { auth: true });

route('POST', '/api/password', (ctx) => {
  const b = ctx.body || {};
  const oldHash = hashPassword(String(b.oldPassword || ''), ctx.user.salt);
  if (oldHash !== ctx.user.pass) {
    return { status: 400, body: { error: '原密码不对' } };
  }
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
    id: uid(),
    kind: 'group',
    name: groupName,
    avatar: String(b.avatar || '👥').slice(0, 8),
    ownerId: ctx.user.id,
    memberIds: Array.from(ids),
    createdAt: now(),
  };
  db.conversations[conv.id] = conv;
  db.messages[conv.id] = [];
  addMessage(conv, ctx.user, ctx.user.nickname + ' 创建了群聊「' + groupName + '」', 'system');
  return { body: convView(conv, ctx.user.id) };
}, { auth: true });

route('POST', '/api/conversations/:id/members', (ctx) => {
  const conv = db.conversations[ctx.params.id];
  if (!conv || !conv.memberIds.includes(ctx.user.id)) {
    return { status: 404, body: { error: '会话不存在' } };
  }
  if (conv.kind !== 'group') return { status: 400, body: { error: '私聊不能加人' } };
  const ids = Array.isArray((ctx.body || {}).memberIds) ? ctx.body.memberIds : [];
  ids.forEach((id) => {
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
  return { body: (db.messages[conv.id] || []).slice(-200) };
}, { auth: true });

route('POST', '/api/conversations/:id/messages', (ctx) => {
  const conv = db.conversations[ctx.params.id];
  if (!conv || !conv.memberIds.includes(ctx.user.id)) {
    return { status: 403, body: { error: '你不在这个会话里' } };
  }
  const text = String((ctx.body || {}).text || '').trim();
  if (!text) return { status: 400, body: { error: '消息不能为空' } };
  if (text.length > 2000) return { status: 400, body: { error: '消息太长了' } };
  return { body: addMessage(conv, ctx.user, text, 'text') };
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
  const verb = delta > 0
    ? '发放了 ' + delta + ' 金币'
    : '收回了 ' + Math.abs(delta) + ' 金币';
  officialTell(user, '官方给你' + verb + '，当前余额 ' + user.coins);
  broadcast([user.id], { type: 'user', user: pub(user) });
  return { body: pub(user) };
}, { auth: true, admin: true });

// ---------------------------------------------------------------- HTTP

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

  const found = matchRoute(req.method, url.pathname);
  if (!found) {
    sendJson(res, 404, { error: '没有这个接口' });
    return;
  }

  const ctx = {
    req,
    res,
    params: found.params,
    query: url.searchParams,
    ip: clientIp(req),
    body: {},
    user: null,
    token: '',
  };

  try {
    if (req.method !== 'GET') ctx.body = await readBody(req);

    if (found.route.auth) {
      const header = req.headers.authorization || '';
      ctx.token = header.startsWith('Bearer ') ? header.slice(7) : '';
      const userId = db.tokens[ctx.token];
      const user = userId ? db.users[userId] : null;
      if (!user) {
        sendJson(res, 401, { error: '登录已失效，请重新登录' });
        return;
      }
      ctx.user = user;
    }

    if (found.route.admin && !ctx.user.isAdmin) {
      sendJson(res, 403, { error: '只有官方账号可以这样操作' });
      return;
    }

    const result = found.route.handler(ctx) || {};
    sendJson(res, result.status || 200, result.body || {});
  } catch (e) {
    console.error('请求出错：', req.method, url.pathname, e.message);
    sendJson(res, 500, { error: '服务器内部错误' });
  }
});

// ---------------------------------------------------------------- 启动

load();
if (!findUserByName('admin')) {
  const admin = createUser('admin', 'zhujun0909', '官方账号', '🛡️', 4);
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
  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }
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
    try {
      parseFrames(client, chunk);
    } catch (e) {
      console.error('ws 解析出错：', e.message);
      socket.destroy();
    }
  });
  socket.on('error', () => {});
  socket.on('close', () => {
    const set = sockets.get(userId);
    if (set) {
      set.delete(client);
      if (!set.size) sockets.delete(userId);
    }
  });
});

const heartbeat = setInterval(() => {
  sockets.forEach((set) => {
    set.forEach((client) => sendFrame(client, JSON.stringify({ type: 'ping' })));
  });
}, 30 * 1000);
heartbeat.unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log('聊天服务器已启动：http://0.0.0.0:' + PORT);
  console.log('数据文件：' + DATA_FILE);
});
