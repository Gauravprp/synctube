require('dotenv').config();

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY;

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---------------------------------------------------------------------------
// YouTube Data API v3 Search & Quota-Saving Cache
// ---------------------------------------------------------------------------
// YouTube Data API v3 search.list costs 100 quota units per call (default daily
// quota is 10,000 units). Caching identical queries for 10 minutes prevents
// redundant API calls when users type, backspace, or search popular tracks.
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const SEARCH_CACHE_MAX_SIZE = 100;
const searchCache = new Map();

function getCachedSearch(query) {
  const key = query.toLowerCase().trim();
  const entry = searchCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > SEARCH_CACHE_TTL_MS) {
    searchCache.delete(key);
    return null;
  }
  return entry.results;
}

function setCachedSearch(query, results) {
  const key = query.toLowerCase().trim();
  if (searchCache.size >= SEARCH_CACHE_MAX_SIZE) {
    // Evict oldest entry
    const oldestKey = searchCache.keys().next().value;
    searchCache.delete(oldestKey);
  }
  searchCache.set(key, { results, timestamp: Date.now() });
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, hasApiKey: Boolean(YOUTUBE_API_KEY) });
});

// ---------------------------------------------------------------------------
// Lightweight User Auth, Liked Songs & Saved Playlists (JSON file store)
// ---------------------------------------------------------------------------
const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const AUTH_SECRET = process.env.AUTH_SECRET || process.env.YOUTUBE_API_KEY || 'synctube-secret-key';

function createAuthToken(username) {
  const sig = crypto.createHmac('sha256', AUTH_SECRET).update(username).digest('hex');
  return `${username}.${sig}`;
}

function verifyAuthToken(token) {
  if (!token || !token.includes('.')) return null;
  const [username, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', AUTH_SECRET).update(username).digest('hex');
  if (sig.length !== expected.length) return null;
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected)) ? username : null;
}

function loadUsers() {
  try {
    if (!fs.existsSync(USERS_FILE)) return {};
    return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveUsers(users) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}

// Seed default admin/admin account if not present
(function seedDefaultAdmin() {
  const users = loadUsers();
  if (!users.admin) {
    users.admin = {
      passwordHash: hashPassword('admin'),
      likedSongs: [],
      playlists: []
    };
    saveUsers(users);
  }
})();

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const check = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(check, 'hex'));
}

function requireAuth(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const username = verifyAuthToken(token);
  if (!username) return res.status(401).json({ error: 'Please log in first.' });
  req.username = username;
  next();
}

app.post('/api/auth/register', (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (username.length < 3 || password.length < 4) {
    return res.status(400).json({ error: 'Username (3+ chars) and password (4+ chars) required.' });
  }
  const users = loadUsers();
  if (users[username]) {
    return res.status(409).json({ error: 'Username already exists.' });
  }
  users[username] = {
    passwordHash: hashPassword(password),
    likedSongs: [],
    playlists: []
  };
  saveUsers(users);
  const token = createAuthToken(username);
  res.json({ token, username, likedSongs: [], playlists: [] });
});

app.post('/api/auth/login', (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const users = loadUsers();
  const user = users[username];
  if (!user || !verifyPassword(password, user.passwordHash)) {
    return res.status(401).json({ error: 'Invalid username or password.' });
  }
  const token = createAuthToken(username);
  res.json({
    token,
    username,
    likedSongs: user.likedSongs || [],
    playlists: user.playlists || []
  });
});

app.get('/api/user/library', requireAuth, (req, res) => {
  const users = loadUsers();
  const user = users[req.username];
  if (!user) return res.status(404).json({ error: 'User not found.' });
  res.json({
    username: req.username,
    likedSongs: user.likedSongs || [],
    playlists: user.playlists || []
  });
});

app.post('/api/user/like', requireAuth, (req, res) => {
  const track = req.body.track;
  if (!track || !track.videoId) return res.status(400).json({ error: 'Invalid track.' });
  const users = loadUsers();
  const user = users[req.username];
  user.likedSongs = user.likedSongs || [];
  const exists = user.likedSongs.some((t) => t.videoId === track.videoId);
  if (exists) {
    user.likedSongs = user.likedSongs.filter((t) => t.videoId !== track.videoId);
  } else {
    user.likedSongs.unshift({
      videoId: track.videoId,
      title: track.title || 'Untitled',
      channelTitle: track.channelTitle || '',
      thumbnail: track.thumbnail || ''
    });
  }
  saveUsers(users);
  res.json({ likedSongs: user.likedSongs, liked: !exists });
});

app.post('/api/user/playlists', requireAuth, (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Playlist name required.' });
  const users = loadUsers();
  const user = users[req.username];
  user.playlists = user.playlists || [];
  const playlist = { id: crypto.randomUUID().slice(0, 8), name, tracks: [] };
  user.playlists.push(playlist);
  saveUsers(users);
  res.json({ playlists: user.playlists, playlist });
});

app.post('/api/user/playlists/:id/tracks', requireAuth, (req, res) => {
  const track = req.body.track;
  if (!track || !track.videoId) return res.status(400).json({ error: 'Invalid track.' });
  const users = loadUsers();
  const user = users[req.username];
  const pl = (user.playlists || []).find((p) => p.id === req.params.id);
  if (!pl) return res.status(404).json({ error: 'Playlist not found.' });
  if (!pl.tracks.some((t) => t.videoId === track.videoId)) {
    pl.tracks.push({
      videoId: track.videoId,
      title: track.title || 'Untitled',
      channelTitle: track.channelTitle || '',
      thumbnail: track.thumbnail || ''
    });
    saveUsers(users);
  }
  res.json({ playlists: user.playlists });
});

// ---------------------------------------------------------------------------
// Lightweight User Auth, Liked Songs & Saved Playlists (JSON file store)
// ---------------------------------------------------------------------------
const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const AUTH_SECRET = process.env.AUTH_SECRET || process.env.YOUTUBE_API_KEY || 'synctube-secret-key';

function createAuthToken(username) {
  const sig = crypto.createHmac('sha256', AUTH_SECRET).update(username).digest('hex');
  return `${username}.${sig}`;
}

function verifyAuthToken(token) {
  if (!token || !token.includes('.')) return null;
  const [username, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', AUTH_SECRET).update(username).digest('hex');
  if (sig.length !== expected.length) return null;
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected)) ? username : null;
}

function loadUsers() {
  try {
    if (!fs.existsSync(USERS_FILE)) return {};
    return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveUsers(users) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}

// Seed default admin/admin account if not present
(function seedDefaultAdmin() {
  const users = loadUsers();
  if (!users.admin) {
    users.admin = {
      passwordHash: hashPassword('admin'),
      likedSongs: [],
      playlists: []
    };
    saveUsers(users);
  }
})();

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const check = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(check, 'hex'));
}

function requireAuth(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const username = verifyAuthToken(token);
  if (!username) return res.status(401).json({ error: 'Please log in first.' });
  req.username = username;
  next();
}

app.post('/api/auth/register', (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (username.length < 3 || password.length < 4) {
    return res.status(400).json({ error: 'Username (3+ chars) and password (4+ chars) required.' });
  }
  const users = loadUsers();
  if (users[username]) {
    return res.status(409).json({ error: 'Username already exists.' });
  }
  users[username] = {
    passwordHash: hashPassword(password),
    likedSongs: [],
    playlists: []
  };
  saveUsers(users);
  const token = createAuthToken(username);
  res.json({ token, username, likedSongs: [], playlists: [] });
});

app.post('/api/auth/login', (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const users = loadUsers();
  const user = users[username];
  if (!user || !verifyPassword(password, user.passwordHash)) {
    return res.status(401).json({ error: 'Invalid username or password.' });
  }
  const token = createAuthToken(username);
  res.json({
    token,
    username,
    likedSongs: user.likedSongs || [],
    playlists: user.playlists || []
  });
});

app.get('/api/user/library', requireAuth, (req, res) => {
  const users = loadUsers();
  const user = users[req.username];
  if (!user) return res.status(404).json({ error: 'User not found.' });
  res.json({
    username: req.username,
    likedSongs: user.likedSongs || [],
    playlists: user.playlists || []
  });
});

app.post('/api/user/like', requireAuth, (req, res) => {
  const track = req.body.track;
  if (!track || !track.videoId) return res.status(400).json({ error: 'Invalid track.' });
  const users = loadUsers();
  const user = users[req.username];
  user.likedSongs = user.likedSongs || [];
  const exists = user.likedSongs.some((t) => t.videoId === track.videoId);
  if (exists) {
    user.likedSongs = user.likedSongs.filter((t) => t.videoId !== track.videoId);
  } else {
    user.likedSongs.unshift({
      videoId: track.videoId,
      title: track.title || 'Untitled',
      channelTitle: track.channelTitle || '',
      thumbnail: track.thumbnail || ''
    });
  }
  saveUsers(users);
  res.json({ likedSongs: user.likedSongs, liked: !exists });
});

app.post('/api/user/playlists', requireAuth, (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Playlist name required.' });
  const users = loadUsers();
  const user = users[req.username];
  user.playlists = user.playlists || [];
  const playlist = { id: crypto.randomUUID().slice(0, 8), name, tracks: [] };
  user.playlists.push(playlist);
  saveUsers(users);
  res.json({ playlists: user.playlists, playlist });
});

app.post('/api/user/playlists/:id/tracks', requireAuth, (req, res) => {
  const track = req.body.track;
  if (!track || !track.videoId) return res.status(400).json({ error: 'Invalid track.' });
  const users = loadUsers();
  const user = users[req.username];
  const pl = (user.playlists || []).find((p) => p.id === req.params.id);
  if (!pl) return res.status(404).json({ error: 'Playlist not found.' });
  if (!pl.tracks.some((t) => t.videoId === track.videoId)) {
    pl.tracks.push({
      videoId: track.videoId,
      title: track.title || 'Untitled',
      channelTitle: track.channelTitle || '',
      thumbnail: track.thumbnail || ''
    });
    saveUsers(users);
  }
  res.json({ playlists: user.playlists });
});

app.get('/api/search', async (req, res) => {
  const query = (req.query.q || '').trim();
  if (!query) {
    return res.status(400).json({ error: 'Missing search query parameter "q".' });
  }

  if (!YOUTUBE_API_KEY) {
    return res.status(500).json({
      error: 'YOUTUBE_API_KEY is not configured on the server.'
    });
  }

  const cached = getCachedSearch(query);
  if (cached) {
    return res.json({ results: cached, cached: true });
  }

  try {
    const url = new URL('https://www.googleapis.com/youtube/v3/search');
    url.searchParams.set('part', 'snippet');
    url.searchParams.set('type', 'video');
    url.searchParams.set('videoCategoryId', '10'); // Music category only
    url.searchParams.set('videoEmbeddable', 'true');
    url.searchParams.set('maxResults', '10');
    url.searchParams.set('q', query);
    url.searchParams.set('key', YOUTUBE_API_KEY);

    const response = await fetch(url.toString());
    const data = await response.json();

    if (!response.ok) {
      const message = data?.error?.message || 'YouTube API request failed.';
      return res.status(response.status).json({ error: message });
    }

    const items = data.items || [];
    const videoIds = items.map((item) => item.id.videoId).filter(Boolean);

    // Fetch view counts via videos.list (costs only 1 quota unit)
    const viewCountMap = new Map();
    if (videoIds.length > 0) {
      try {
        const statsUrl = new URL('https://www.googleapis.com/youtube/v3/videos');
        statsUrl.searchParams.set('part', 'statistics');
        statsUrl.searchParams.set('id', videoIds.join(','));
        statsUrl.searchParams.set('key', YOUTUBE_API_KEY);
        const statsRes = await fetch(statsUrl.toString());
        if (statsRes.ok) {
          const statsData = await statsRes.json();
          for (const v of statsData.items || []) {
            viewCountMap.set(v.id, Number(v.statistics?.viewCount || 0));
          }
        }
      } catch {
        // Non-fatal: proceed without view counts if statistics call fails
      }
    }

    const results = items.map((item) => ({
      videoId: item.id.videoId,
      title: item.snippet.title,
      channelTitle: item.snippet.channelTitle,
      viewCount: viewCountMap.get(item.id.videoId) || 0,
      thumbnail:
        item.snippet.thumbnails?.medium?.url ||
        item.snippet.thumbnails?.default?.url ||
        ''
    }));

    setCachedSearch(query, results);
    return res.json({ results, cached: false });
  } catch (err) {
    console.error('YouTube search error:', err);
    return res.status(500).json({ error: 'Failed to reach YouTube Data API.' });
  }
});

// Serve the SPA for any /room/:roomId route
app.get('/room/:roomId', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ---------------------------------------------------------------------------
// Real-Time Room State & WebSocket Sync
// ---------------------------------------------------------------------------
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

/**
 * In-memory room store:
 * roomId -> {
 *   clients: Map<ws, { id: string, name: string }>,
 *   currentTrack: { videoId, title, channelTitle, thumbnail } | null,
 *   isPlaying: boolean,
 *   baseTime: number,        // Playback position (seconds) at lastUpdateAt
 *   lastUpdateAt: number,    // Server timestamp (ms) when baseTime was recorded
 *   queue: Array<{ id, videoId, title, channelTitle, thumbnail, addedBy }>
 * }
 */
const rooms = new Map();

function getOrCreateRoom(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, {
      clients: new Map(),
      currentTrack: null,
      isPlaying: false,
      baseTime: 0,
      lastUpdateAt: Date.now(),
      queue: []
    });
  }
  return rooms.get(roomId);
}

/**
 * Computes the room's true playback position right now by advancing
 * `baseTime` by elapsed wall-clock time if the room is currently playing.
 */
function getEffectiveCurrentTime(room) {
  if (!room.currentTrack) return 0;
  if (!room.isPlaying) return room.baseTime;
  const elapsedSeconds = Math.max(0, (Date.now() - room.lastUpdateAt) / 1000);
  return room.baseTime + elapsedSeconds;
}

function sendJson(ws, payload) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastToRoom(room, payload, excludeWs = null) {
  const message = JSON.stringify(payload);
  for (const clientWs of room.clients.keys()) {
    if (clientWs !== excludeWs && clientWs.readyState === clientWs.OPEN) {
      clientWs.send(message);
    }
  }
}

function getParticipantsList(room) {
  return Array.from(room.clients.values()).map((c) => ({
    id: c.id,
    name: c.name
  }));
}

function buildRoomStatePayload(room) {
  return {
    type: 'room_state',
    currentTrack: room.currentTrack,
    videoId: room.currentTrack ? room.currentTrack.videoId : null,
    isPlaying: room.isPlaying,
    currentTime: getEffectiveCurrentTime(room),
    serverTimestamp: Date.now(),
    queue: room.queue,
    participants: getParticipantsList(room)
  };
}

wss.on('connection', (ws) => {
  let joinedRoomId = null;
  const clientId = crypto.randomUUID().slice(0, 8);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return sendJson(ws, { type: 'error', message: 'Invalid JSON payload.' });
    }

    if (msg.type === 'join') {
      const roomId = String(msg.roomId || '').trim();
      if (!roomId) {
        return sendJson(ws, { type: 'error', message: 'Room ID is required.' });
      }

      joinedRoomId = roomId;
      const room = getOrCreateRoom(roomId);
      const displayName =
        String(msg.name || '').trim().slice(0, 24) || `Guest-${clientId.slice(0, 4)}`;

      room.clients.set(ws, { id: clientId, name: displayName });

      // Send full room state (with serverTimestamp for latency compensation) to joiner
      sendJson(ws, {
        ...buildRoomStatePayload(room),
        clientId
      });

      // Notify everyone else of updated participant list
      broadcastToRoom(
        room,
        {
          type: 'participants_update',
          participants: getParticipantsList(room)
        },
        ws
      );
      return;
    }

    if (!joinedRoomId || !rooms.has(joinedRoomId)) {
      return sendJson(ws, { type: 'error', message: 'Join a room first.' });
    }

    const room = rooms.get(joinedRoomId);
    const sender = room.clients.get(ws);

    switch (msg.type) {
      case 'request_sync': {
        sendJson(ws, buildRoomStatePayload(room));
        break;
      }

      case 'ping': {
        sendJson(ws, { type: 'pong', serverTimestamp: Date.now() });
        break;
      }

      case 'track_change': {
        if (!msg.track || !msg.track.videoId) return;
        room.currentTrack = {
          videoId: msg.track.videoId,
          title: msg.track.title || 'Untitled Track',
          channelTitle: msg.track.channelTitle || '',
          thumbnail: msg.track.thumbnail || ''
        };
        room.baseTime = Number(msg.currentTime) || 0;
        room.isPlaying = msg.isPlaying !== false;
        room.lastUpdateAt = Date.now();

        broadcastToRoom(room, {
          type: 'track_change',
          track: room.currentTrack,
          videoId: room.currentTrack.videoId,
          currentTime: room.baseTime,
          isPlaying: room.isPlaying,
          serverTimestamp: room.lastUpdateAt,
          triggeredBy: sender?.name
        });
        break;
      }

      case 'play': {
        if (!room.currentTrack) return;
        room.baseTime =
          typeof msg.currentTime === 'number'
            ? msg.currentTime
            : getEffectiveCurrentTime(room);
        room.isPlaying = true;
        room.lastUpdateAt = Date.now();

        broadcastToRoom(
          room,
          {
            type: 'play',
            videoId: room.currentTrack.videoId,
            currentTime: room.baseTime,
            serverTimestamp: room.lastUpdateAt,
            triggeredBy: sender?.name
          },
          ws
        );
        break;
      }

      case 'pause': {
        if (!room.currentTrack) return;
        room.baseTime =
          typeof msg.currentTime === 'number'
            ? msg.currentTime
            : getEffectiveCurrentTime(room);
        room.isPlaying = false;
        room.lastUpdateAt = Date.now();

        broadcastToRoom(
          room,
          {
            type: 'pause',
            videoId: room.currentTrack.videoId,
            currentTime: room.baseTime,
            serverTimestamp: room.lastUpdateAt,
            triggeredBy: sender?.name
          },
          ws
        );
        break;
      }

      case 'seek': {
        if (!room.currentTrack || typeof msg.currentTime !== 'number') return;
        room.baseTime = Math.max(0, msg.currentTime);
        room.lastUpdateAt = Date.now();

        broadcastToRoom(
          room,
          {
            type: 'seek',
            videoId: room.currentTrack.videoId,
            currentTime: room.baseTime,
            isPlaying: room.isPlaying,
            serverTimestamp: room.lastUpdateAt,
            triggeredBy: sender?.name
          },
          ws
        );
        break;
      }

      case 'queue_add': {
        if (!msg.track || !msg.track.videoId) return;
        const item = {
          id: crypto.randomUUID().slice(0, 8),
          videoId: msg.track.videoId,
          title: msg.track.title || 'Untitled Track',
          channelTitle: msg.track.channelTitle || '',
          thumbnail: msg.track.thumbnail || '',
          addedBy: sender?.name || 'Guest'
        };
        room.queue.push(item);
        broadcastToRoom(room, { type: 'queue_update', queue: room.queue });
        break;
      }

      case 'queue_remove': {
        if (!msg.queueItemId) return;
        room.queue = room.queue.filter((item) => item.id !== msg.queueItemId);
        broadcastToRoom(room, { type: 'queue_update', queue: room.queue });
        break;
      }

      case 'queue_play_next': {
        if (room.queue.length === 0) return;
        const nextTrack = room.queue.shift();
        room.currentTrack = {
          videoId: nextTrack.videoId,
          title: nextTrack.title,
          channelTitle: nextTrack.channelTitle,
          thumbnail: nextTrack.thumbnail
        };
        room.baseTime = 0;
        room.isPlaying = true;
        room.lastUpdateAt = Date.now();

        broadcastToRoom(room, { type: 'queue_update', queue: room.queue });
        broadcastToRoom(room, {
          type: 'track_change',
          track: room.currentTrack,
          videoId: room.currentTrack.videoId,
          currentTime: 0,
          isPlaying: true,
          serverTimestamp: room.lastUpdateAt,
          triggeredBy: 'Queue'
        });
        break;
      }

      default:
        break;
    }
  });

  ws.on('close', () => {
    if (!joinedRoomId || !rooms.has(joinedRoomId)) return;
    const room = rooms.get(joinedRoomId);
    room.clients.delete(ws);

    if (room.clients.size === 0) {
      // Clean up empty rooms to prevent memory leaks
      rooms.delete(joinedRoomId);
    } else {
      broadcastToRoom(room, {
        type: 'participants_update',
        participants: getParticipantsList(room)
      });
    }
  });
});

server.listen(PORT, () => {
  console.log(`YouTube Sync Rooms running at http://localhost:${PORT}`);
});
