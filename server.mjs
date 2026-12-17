import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { MongoClient } from 'mongodb';

try {
  process.loadEnvFile();
} catch {
  // Bỏ qua nếu không có file .env (ví dụ khi chạy trên Render/production)
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, 'pe');
const dataDir = process.env.DATA_DIR
  ? process.env.DATA_DIR
  : __dirname;
await fs.mkdir(dataDir, { recursive: true });
const db = new DatabaseSync(path.join(dataDir, 'invitation.db'));

const mongoUri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017';
const mongoDbName = process.env.MONGODB_DB || 'invitation';
const mongoClient = new MongoClient(mongoUri);
await mongoClient.connect();
const mongoDb = mongoClient.db(mongoDbName);
const wishesCollection = mongoDb.collection('wishes');
await wishesCollection.createIndex({ card_id: 1, created_at: -1 });
const settingsCollection = mongoDb.collection('invitation_settings');
const dataCollection = mongoDb.collection('data');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS cards (
    id TEXT PRIMARY KEY,
    owner_id TEXT,
    theme TEXT NOT NULL DEFAULT 'girl',
    nickname TEXT,
    fullname TEXT,
    dad TEXT,
    mom TEXT,
    datetime TEXT,
    lunar TEXT,
    venue_name TEXT,
    venue_address TEXT,
    message TEXT,
    photo_url TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
  );

  CREATE TABLE IF NOT EXISTS card_wishes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    card_id TEXT NOT NULL,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    count TEXT,
    wish TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    FOREIGN KEY(card_id) REFERENCES cards(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS invitation_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    theme TEXT NOT NULL DEFAULT 'girl',
    nickname TEXT NOT NULL,
    fullname TEXT NOT NULL,
    dad TEXT NOT NULL,
    mom TEXT NOT NULL,
    datetime TEXT NOT NULL,
    lunar TEXT,
    venue_name TEXT,
    venue_address TEXT,
    message TEXT,
    photo_url TEXT
  );

  CREATE TABLE IF NOT EXISTS wishes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    count TEXT,
    wish TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
  );
`);

try {
  db.prepare('SELECT owner_id FROM cards LIMIT 1').get();
} catch {
  db.exec('ALTER TABLE cards ADD COLUMN owner_id TEXT');
}

const adminEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase();
const adminPassword = process.env.ADMIN_PASSWORD;
if (adminEmail && adminPassword) {
  const existingAdmin = db.prepare('SELECT id FROM users WHERE email = ?').get(adminEmail);
  if (!existingAdmin) {
    db.prepare('INSERT INTO users (id, email, password_hash, display_name) VALUES (?, ?, ?, ?)')
      .run(randomUUID(), adminEmail, hashPassword(adminPassword), 'Quản trị viên');
  } else {
    db.prepare('UPDATE users SET password_hash = ?, display_name = ? WHERE email = ?')
      .run(hashPassword(adminPassword), 'Quản trị viên', adminEmail);
  }
}

const defaultSettings = {
  theme: 'girl',
  nickname: 'Lan Chi',
  fullname: 'Cherry',
  dad: '',
  mom: '',
  datetime: '2026-12-23T17:30',
  lunar: '(Tức ngày 15 tháng 11 năm Bính Ngọ)',
  venueName: 'Tại Tư Gia Khu Ga Lùm - TDP Lũng Giang - Phường Tiền Du',
  venueAddress: '',
  subtitle: 'Bé là\nmay mắn, đáng yêu và luôn được yêu thương!',
  message: 'Sự hiện diện của Quý khách là niềm vui hạnh phúc và mời quý vị đến chung vui cùng gia đình!',
  photoUrl: '/baby.jpg'
};

const existingDefaultSettings = await settingsCollection.findOne({ _id: 'default' });
if (!existingDefaultSettings) {
  await settingsCollection.insertOne({ _id: 'default', ...defaultSettings });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

async function uploadToCloudinary(dataUrl) {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim();
  const apiKey = process.env.CLOUDINARY_API_KEY?.trim();
  const apiSecret = process.env.CLOUDINARY_API_SECRET?.trim();
  if (!cloudName || !apiKey || !apiSecret) {
    return dataUrl;
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const folder = 'invitation';
  const signatureBase = `folder=${folder}&timestamp=${timestamp}${apiSecret}`;
  const signature = createHash('sha1').update(signatureBase).digest('hex');

  const form = new FormData();
  form.append('file', dataUrl);
  form.append('api_key', apiKey);
  form.append('timestamp', String(timestamp));
  form.append('folder', folder);
  form.append('signature', signature);

  const res = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/image/upload`, {
    method: 'POST',
    body: form
  });
  const result = await res.json();
  if (!res.ok || !result.secure_url) {
    throw new Error(result?.error?.message || 'Cloudinary upload failed');
  }
  return result.secure_url;
}

async function readJson(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 15 * 1024 * 1024) throw new Error('Payload too large');
  }
  return body ? JSON.parse(body) : {};
}

function getCardId(url) {
  const value = url.searchParams.get('card');
  return value && /^[a-zA-Z0-9_-]{1,64}$/.test(value) ? value : 'main';
}

async function ensureCard(cardId, ownerId = null) {
  if (!ownerId && cardId === 'main' && adminEmail) {
    const admin = db.prepare('SELECT id FROM users WHERE email = ?').get(adminEmail);
    ownerId = admin ? admin.id : null;
  }
  const existingCard = await dataCollection.findOne({ _id: cardId });
  if (existingCard) {
    if (ownerId && !existingCard.owner_id) {
      await dataCollection.updateOne({ _id: cardId }, { $set: { owner_id: ownerId } });
    }
    return;
  }

  const source = (await settingsCollection.findOne({ _id: 'default' })) || defaultSettings;
  const now = new Date();
  await dataCollection.insertOne({
    _id: cardId,
    owner_id: ownerId,
    theme: source.theme,
    nickname: source.nickname,
    fullname: source.fullname,
    dad: source.dad,
    mom: source.mom,
    datetime: source.datetime,
    lunar: source.lunar,
    venueName: source.venueName,
    venueAddress: source.venueAddress,
    subtitle: source.subtitle || '',
    message: source.message,
    photoUrl: source.photoUrl,
    created_at: now,
    updated_at: now
  });
}

async function getSettings(cardId = 'main') {
  await ensureCard(cardId);
  const doc = await dataCollection.findOne({ _id: cardId });
  return {
    cardId: doc._id,
    theme: doc.theme,
    nickname: doc.nickname,
    fullname: doc.fullname,
    dad: doc.dad,
    mom: doc.mom,
    datetime: doc.datetime,
    lunar: doc.lunar,
    venueName: doc.venueName,
    venueAddress: doc.venueAddress,
    subtitle: doc.subtitle || '',
    message: doc.message,
    photoUrl: doc.photoUrl
  };
}

function cleanText(value, maxLength) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const actual = scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return expected.length === actual.length && timingSafeEqual(actual, expected);
}

function parseCookies(req) {
  const result = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) result[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return result;
}

function getCurrentUser(req) {
  const sessionId = parseCookies(req).session;
  if (!sessionId) return null;
  const now = Math.floor(Date.now() / 1000);
  const row = db.prepare(`
    SELECT u.id, u.email, u.display_name AS displayName
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.id = ? AND s.expires_at > ?
  `).get(sessionId, now);
  return row || null;
}

function setSessionCookie(res, sessionId) {
  res.setHeader('Set-Cookie', `session=${encodeURIComponent(sessionId)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${30 * 24 * 60 * 60}`);
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', 'session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  try {
    if (url.pathname === '/api/health') {
      sendJson(res, 200, { status: 'ok' });
      return;
    }

    if (url.pathname === '/api/auth/register' && req.method === 'POST') {
      sendJson(res, 403, { error: 'Chỉ tài khoản quản trị được phép chỉnh sửa thiệp.' });
      return;
    }

    if (url.pathname === '/api/auth/login' && req.method === 'POST') {
      const data = await readJson(req);
      const email = cleanText(data.email, 180).toLowerCase();
      const password = typeof data.password === 'string' ? data.password : '';
      const user = db.prepare('SELECT id, email, password_hash, display_name AS displayName FROM users WHERE email = ?').get(email);
      if (email !== adminEmail || !user || !verifyPassword(password, user.password_hash)) {
        sendJson(res, 401, { error: 'Email hoặc mật khẩu không đúng.' });
        return;
      }
      const sessionId = randomBytes(32).toString('hex');
      db.prepare('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)')
        .run(sessionId, user.id, Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60);
      setSessionCookie(res, sessionId);
      sendJson(res, 200, { id: user.id, email: user.email, displayName: user.displayName });
      return;
    }

    if (url.pathname === '/api/auth/logout' && req.method === 'POST') {
      const sessionId = parseCookies(req).session;
      if (sessionId) db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
      clearSessionCookie(res);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (url.pathname === '/api/auth/me' && req.method === 'GET') {
      sendJson(res, 200, getCurrentUser(req) || null);
      return;
    }

    if (url.pathname === '/api/cards' && req.method === 'POST') {
      const user = getCurrentUser(req);
      if (!user || user.email !== adminEmail) {
        sendJson(res, 401, { error: 'Vui lòng đăng nhập để tạo thiệp.' });
        return;
      }
      const data = await readJson(req);
      const cardId = /^[a-zA-Z0-9_-]{1,64}$/.test(cleanText(data.cardId, 64))
        ? cleanText(data.cardId, 64)
        : randomBytes(16).toString('hex');
      await ensureCard(cardId, user.id);
      sendJson(res, 201, { cardId });
      return;
    }

    if (url.pathname === '/api/cards' && req.method === 'GET') {
      const user = getCurrentUser(req);
      if (!user) {
        sendJson(res, 401, { error: 'Vui lòng đăng nhập.' });
        return;
      }
      const cards = db.prepare(`
        SELECT id AS cardId, nickname, fullname, datetime, updated_at AS updatedAt
        FROM cards WHERE owner_id = ? ORDER BY updated_at DESC
      `).all(user.id);
      sendJson(res, 200, cards);
      return;
    }

    if (url.pathname === '/api/settings') {
      if (req.method === 'GET') {
        const cardId = getCardId(url);
        sendJson(res, 200, await getSettings(cardId));
        return;
      }
      if (req.method === 'PUT') {
        const data = await readJson(req);
        const user = getCurrentUser(req);
        if (!user || user.email !== adminEmail) {
          sendJson(res, 401, { error: 'Vui lòng đăng nhập tài khoản quản trị để chỉnh sửa thiệp.' });
          return;
        }
        const cardId = getCardId(url);
        await ensureCard(cardId);
        let photoUrl = typeof data.photoUrl === 'string' ? data.photoUrl.slice(0, 15 * 1024 * 1024) : '';
        if (photoUrl.startsWith('data:image/')) {
          photoUrl = await uploadToCloudinary(photoUrl);
        }
        await dataCollection.updateOne(
          { _id: cardId },
          {
            $set: {
              theme: cleanText(data.theme, 20) || 'girl',
              nickname: cleanText(data.nickname, 100) || 'Bé Yêu',
              fullname: cleanText(data.fullname, 150) || 'Thiên Thần Nhỏ',
              dad: cleanText(data.dad, 100) || 'Ba',
              mom: cleanText(data.mom, 100) || 'Mẹ',
              datetime: cleanText(data.datetime, 100),
              lunar: cleanText(data.lunar, 200),
              venueName: cleanText(data.venueName, 200),
              venueAddress: cleanText(data.venueAddress, 300),
              subtitle: cleanText(data.subtitle, 500),
              message: cleanText(data.message, 5000),
              photoUrl,
              updated_at: new Date()
            }
          }
        );
        sendJson(res, 200, await getSettings(cardId));
        return;
      }
    }

    if (url.pathname === '/api/wishes') {
      if (req.method === 'GET') {
        const cardId = getCardId(url);
        const docs = await wishesCollection
          .find({ card_id: cardId })
          .sort({ created_at: -1 })
          .toArray();
        const rows = docs.map((doc) => {
          const d = doc.created_at instanceof Date ? doc.created_at : new Date(doc.created_at);
          const pad = (n) => String(n).padStart(2, '0');
          const time = Number.isNaN(d.getTime())
            ? ''
            : `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
          return {
            id: doc._id.toString(),
            name: doc.name,
            status: doc.status,
            count: doc.count || '',
            wish: doc.wish,
            time
          };
        });
        sendJson(res, 200, rows);
        return;
      }
      if (req.method === 'POST') {
        const data = await readJson(req);
        const cardId = getCardId(url);
        await ensureCard(cardId);
        const name = cleanText(data.name, 150);
        const wish = cleanText(data.wish, 2000);
        const status = cleanText(data.status, 100);
        if (!name || !wish) {
          sendJson(res, 400, { error: 'Tên và lời chúc là bắt buộc.' });
          return;
        }
        const finalStatus = status || 'Gửi lời chúc từ xa';
        const finalCount = cleanText(data.count, 50);
        const result = await wishesCollection.insertOne({
          card_id: cardId,
          name,
          status: finalStatus,
          count: finalCount,
          wish,
          created_at: new Date()
        });
        sendJson(res, 201, {
          id: result.insertedId.toString(),
          name,
          status: finalStatus,
          count: finalCount,
          wish,
          time: 'Vừa gửi'
        });
        return;
      }
    }

    if (req.method === 'GET') {
      const requested = url.pathname === '/' ? '/index.html' : url.pathname;
      const filePath = path.normalize(path.join(rootDir, requested));
      if (!filePath.startsWith(rootDir)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      const data = await fs.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml' };
      res.writeHead(200, { 'Content-Type': `${types[ext] || 'application/octet-stream'}; charset=utf-8` });
      res.end(data);
      return;
    }

    sendJson(res, 404, { error: 'Không tìm thấy.' });
  } catch (error) {
    console.error(error);
    const status = error instanceof SyntaxError ? 400 : 500;
    sendJson(res, status, { error: status === 400 ? 'Dữ liệu gửi lên không hợp lệ.' : 'Đã xảy ra lỗi máy chủ.' });
  }
});

const port = Number(process.env.PORT) || 3000;
server.listen(port, '0.0.0.0', () => {
  console.log(`Invitation backend running at http://localhost:${port}`);
});
