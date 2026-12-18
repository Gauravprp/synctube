// ---------------------------------------------------------------------------
// SyncTube Client Application
// ---------------------------------------------------------------------------

const DRIFT_THRESHOLD_SECONDS = 0.5;
const DRIFT_CHECK_INTERVAL_MS = 3000;
const SEARCH_DEBOUNCE_MS = 400;

// Application state
const state = {
  roomId: null,
  clientId: null,
  displayName: localStorage.getItem('synctube_name') || '',
  ws: null,
  player: null,
  playerReady: false,
  audioUnlocked: false,
  audioOnly: true,
  heartbeatTimer: null,

  // Remote room playback state (used for drift checks & re-sync)
  currentTrack: null,
  isPlaying: false,
  lastSyncedTime: 0,
  lastServerTimestamp: Date.now(),

  // Prevents echoing remote state changes back to the server
  isApplyingRemoteState: false,
  lastKnownPlayerTime: 0,

  // Client-side search cache to avoid redundant /api/search calls
  searchCache: new Map(),

  // User account & library
  authToken: localStorage.getItem('synctube_token') || '',
  username: localStorage.getItem('synctube_username') || '',
  likedSongs: [],
  playlists: []
};

// DOM Elements
const landingView = document.getElementById('landing-view');
const roomView = document.getElementById('room-view');
const landingLoginGate = document.getElementById('landing-login-gate');
const landingRoomGate = document.getElementById('landing-room-gate');
const landingAuthForm = document.getElementById('landing-auth-form');
const landingAuthUsername = document.getElementById('landing-auth-username');
const landingAuthPassword = document.getElementById('landing-auth-password');
const landingAuthError = document.getElementById('landing-auth-error');
const landingRegisterBtn = document.getElementById('landing-register-btn');
const landingUsernameLabel = document.getElementById('landing-username-label');
const landingLogoutBtn = document.getElementById('landing-logout-btn');
const fabRoomBtn = document.getElementById('fab-room-btn');
const roomActionModal = document.getElementById('room-action-modal');
const roomActionBackdrop = document.getElementById('room-action-backdrop');
const roomActionClose = document.getElementById('room-action-close');
const createRoomBtn = document.getElementById('create-room-btn');
const joinRoomForm = document.getElementById('join-room-form');
const joinRoomInput = document.getElementById('join-room-input');

const roomIdLabel = document.getElementById('room-id-label');
const connectionStatus = document.getElementById('connection-status');
const copyLinkBtn = document.getElementById('copy-link-btn');
const autoplayBanner = document.getElementById('autoplay-banner');
const unlockAudioBtn = document.getElementById('unlock-audio-btn');

const playerWrapper = document.getElementById('player-wrapper');
const audioOnlyCard = document.getElementById('audio-only-card');
const audioCoverArt = document.getElementById('audio-cover-art');
const audioCardTitle = document.getElementById('audio-card-title');
const audioCardChannel = document.getElementById('audio-card-channel');

const playPauseBtn = document.getElementById('play-pause-btn');
const nextTrackBtn = document.getElementById('next-track-btn');
const seekSlider = document.getElementById('seek-slider');
const timeCurrentEl = document.getElementById('time-current');
const timeDurationEl = document.getElementById('time-duration');

const scanSyncBtn = document.getElementById('scan-sync-btn');
const qrModal = document.getElementById('qr-modal');
const qrModalBackdrop = document.getElementById('qr-modal-backdrop');
const qrCloseBtn = document.getElementById('qr-close-btn');
const qrCodeContainer = document.getElementById('qr-code-container');

const playerPlaceholder = document.getElementById('player-placeholder');
const nowPlayingTitle = document.getElementById('now-playing-title');
const nowPlayingChannel = document.getElementById('now-playing-channel');
const syncStatusText = document.getElementById('sync-status-text');
const likeCurrentBtn = document.getElementById('like-current-btn');
const savePlaylistCurrentBtn = document.getElementById('save-playlist-current-btn');

const landingAuthBtn = document.getElementById('landing-auth-btn');
const authBtn = document.getElementById('auth-btn');
const authModal = document.getElementById('auth-modal');
const authModalBackdrop = document.getElementById('auth-modal-backdrop');
const authCloseBtn = document.getElementById('auth-close-btn');
const authForm = document.getElementById('auth-form');
const authUsernameInput = document.getElementById('auth-username');
const authPasswordInput = document.getElementById('auth-password');
const authRegisterBtn = document.getElementById('auth-register-submit');
const authError = document.getElementById('auth-error');

const likedCount = document.getElementById('liked-count');
const likedHint = document.getElementById('liked-hint');
const likedList = document.getElementById('liked-list');
const createPlaylistForm = document.getElementById('create-playlist-form');
const newPlaylistNameInput = document.getElementById('new-playlist-name');
const playlistsHint = document.getElementById('playlists-hint');
const playlistsContainer = document.getElementById('playlists-container');

const participantCount = document.getElementById('participant-count');
const participantsList = document.getElementById('participants-list');

const searchInput = document.getElementById('search-input');
const searchStatus = document.getElementById('search-status');
const searchResultsList = document.getElementById('search-results');

const queueCount = document.getElementById('queue-count');
const queueList = document.getElementById('queue-list');
const playNextBtn = document.getElementById('play-next-btn');

// ---------------------------------------------------------------------------
// Routing & Initialization
// ---------------------------------------------------------------------------
function init() {
  const match = window.location.pathname.match(/^\/room\/([^/]+)/);
  if (match) {
    state.roomId = decodeURIComponent(match[1]);
    enterRoomView();
  } else {
    enterLandingView();
  }
  loadUserLibrary();
}

function enterLandingView() {
  landingView.classList.remove('hidden');
  roomView.classList.add('hidden');
  updateLandingGate();
}

function updateLandingGate() {
  if (!landingLoginGate || !landingRoomGate) return;
  if (state.authToken && state.username) {
    landingLoginGate.classList.add('hidden');
    landingRoomGate.classList.remove('hidden');
    if (fabRoomBtn) fabRoomBtn.classList.remove('hidden');
    landingUsernameLabel.textContent = state.username;
  } else {
    landingLoginGate.classList.remove('hidden');
    landingRoomGate.classList.add('hidden');
    if (fabRoomBtn) fabRoomBtn.classList.add('hidden');
  }
}

if (fabRoomBtn) {
  fabRoomBtn.addEventListener('click', () => roomActionModal.classList.remove('hidden'));
}
if (roomActionClose) {
  roomActionClose.addEventListener('click', () => roomActionModal.classList.add('hidden'));
}
if (roomActionBackdrop) {
  roomActionBackdrop.addEventListener('click', () => roomActionModal.classList.add('hidden'));
}

function enterRoomView() {
  landingView.classList.add('hidden');
  roomView.classList.remove('hidden');
  roomIdLabel.textContent = state.roomId;

  // Show the mobile/browser autoplay unlock prompt until the user taps it
  autoplayBanner.classList.remove('hidden');
  applyPlaybackMode(state.audioOnly);

  connectWebSocket();
  startDriftCheckLoop();
  initTabs();
  loadUserLibrary();
  registerServiceWorker();
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
}

function applyPlaybackMode() {
  playerWrapper.classList.add('audio-only-mode');
  audioOnlyCard.classList.toggle('hidden', !state.currentTrack);
}

// QR Code "Scan to Sync" modal
let qrInstance = null;
scanSyncBtn.addEventListener('click', () => {
  qrModal.classList.remove('hidden');
  if (!qrInstance && typeof QRCode !== 'undefined') {
    qrCodeContainer.innerHTML = '';
    qrInstance = new QRCode(qrCodeContainer, {
      text: window.location.href,
      width: 200,
      height: 200,
      colorDark: '#0f1117',
      colorLight: '#ffffff'
    });
  }
});

qrCloseBtn.addEventListener('click', () => qrModal.classList.add('hidden'));
qrModalBackdrop.addEventListener('click', () => qrModal.classList.add('hidden'));

function generateRoomId() {
  const words = ['chill', 'vibe', 'echo', 'lofi', 'nova', 'wave', 'sync'];
  const word = words[Math.floor(Math.random() * words.length)];
  const num = Math.floor(1000 + Math.random() * 9000);
  return `${word}-${num}`;
}

createRoomBtn.addEventListener('click', () => {
  saveDisplayName();
  const roomId = generateRoomId();
  window.location.href = `/room/${encodeURIComponent(roomId)}`;
});

joinRoomForm.addEventListener('submit', (e) => {
  e.preventDefault();
  saveDisplayName();
  const raw = joinRoomInput.value.trim();
  if (!raw) return;
  // Allow pasting either a full URL or just the room ID
  const urlMatch = raw.match(/\/room\/([^/?#]+)/);
  const roomId = urlMatch ? urlMatch[1] : raw;
  window.location.href = `/room/${encodeURIComponent(roomId)}`;
});

function saveDisplayName() {
  state.displayName = state.username || state.displayName || 'Guest';
  localStorage.setItem('synctube_name', state.displayName);
}

if (landingAuthForm) {
  landingAuthForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    await submitLandingAuth('/api/auth/login');
  });
}

if (landingRegisterBtn) {
  landingRegisterBtn.addEventListener('click', () => submitLandingAuth('/api/auth/register'));
}

if (landingLogoutBtn) {
  landingLogoutBtn.addEventListener('click', () => {
    state.authToken = '';
    state.username = '';
    state.likedSongs = [];
    state.playlists = [];
    localStorage.removeItem('synctube_token');
    localStorage.removeItem('synctube_username');
    updateAuthUI();
    updateLandingGate();
  });
}

async function submitLandingAuth(endpoint) {
  landingAuthError.textContent = '';
  const username = landingAuthUsername.value.trim();
  const password = landingAuthPassword.value;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    const data = await res.json();
    if (!res.ok) {
      landingAuthError.textContent = data.error || 'Authentication failed.';
      return;
    }
    state.authToken = data.token;
    state.username = data.username;
    state.displayName = data.username;
    state.likedSongs = data.likedSongs || [];
    state.playlists = data.playlists || [];
    localStorage.setItem('synctube_token', data.token);
    localStorage.setItem('synctube_username', data.username);
    localStorage.setItem('synctube_name', data.username);
    updateAuthUI();
    updateLandingGate();
  } catch {
    landingAuthError.textContent = 'Network error.';
  }
}

copyLinkBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(window.location.href);
    const original = copyLinkBtn.textContent;
    copyLinkBtn.textContent = 'Copied!';
    setTimeout(() => {
      copyLinkBtn.textContent = original;
    }, 1800);
  } catch {
    prompt('Copy this invite link:', window.location.href);
  }
});

// Sidebar Tabs
function initTabs() {
  const tabBtns = document.querySelectorAll('.tab-btn');
  const tabPanels = document.querySelectorAll('.tab-panel');
  tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      tabBtns.forEach((b) => b.classList.toggle('active', b === btn));
      tabPanels.forEach((p) => p.classList.toggle('hidden', p.id !== `tab-${target}`));
    });
  });
}

// ---------------------------------------------------------------------------
// User Auth, Liked Songs & Saved Playlists
// ---------------------------------------------------------------------------
function updateAuthUI() {
  if (state.authToken && state.username) {
    authBtn.textContent = `${state.username} (Logout)`;
    if (landingAuthBtn) landingAuthBtn.textContent = `Logged in as ${state.username} (Logout)`;
    likedHint.classList.add('hidden');
    playlistsHint.classList.add('hidden');
  } else {
    authBtn.textContent = 'Login';
    if (landingAuthBtn) landingAuthBtn.textContent = 'Login / Create Account';
    likedHint.classList.remove('hidden');
    playlistsHint.classList.remove('hidden');
  }
  renderLikedSongs();
  renderPlaylists();
  updateLikeButtonState();
  updateLandingGate();
}

function handleAuthClick() {
  if (state.authToken) {
    state.authToken = '';
    state.username = '';
    state.likedSongs = [];
    state.playlists = [];
    localStorage.removeItem('synctube_token');
    localStorage.removeItem('synctube_username');
    updateAuthUI();
  } else {
    authError.textContent = '';
    authModal.classList.remove('hidden');
  }
}

authBtn.addEventListener('click', handleAuthClick);
if (landingAuthBtn) landingAuthBtn.addEventListener('click', handleAuthClick);

authCloseBtn.addEventListener('click', () => authModal.classList.add('hidden'));
authModalBackdrop.addEventListener('click', () => authModal.classList.add('hidden'));

async function submitAuth(endpoint) {
  authError.textContent = '';
  const username = authUsernameInput.value.trim();
  const password = authPasswordInput.value;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    const data = await res.json();
    if (!res.ok) {
      authError.textContent = data.error || 'Authentication failed.';
      return;
    }
    state.authToken = data.token;
    state.username = data.username;
    state.likedSongs = data.likedSongs || [];
    state.playlists = data.playlists || [];
    localStorage.setItem('synctube_token', data.token);
    localStorage.setItem('synctube_username', data.username);
    authModal.classList.add('hidden');
    updateAuthUI();
  } catch {
    authError.textContent = 'Network error.';
  }
}

authForm.addEventListener('submit', (e) => {
  e.preventDefault();
  submitAuth('/api/auth/login');
});

authRegisterBtn.addEventListener('click', () => submitAuth('/api/auth/register'));

async function loadUserLibrary() {
  if (!state.authToken) {
    updateAuthUI();
    return;
  }
  try {
    const res = await fetch('/api/user/library', {
      headers: { Authorization: `Bearer ${state.authToken}` }
    });
    if (!res.ok) {
      state.authToken = '';
      localStorage.removeItem('synctube_token');
      updateAuthUI();
      return;
    }
    const data = await res.json();
    state.username = data.username;
    state.likedSongs = data.likedSongs || [];
    state.playlists = data.playlists || [];
    updateAuthUI();
  } catch {
    updateAuthUI();
  }
}

function updateLikeButtonState() {
  if (!state.currentTrack) {
    likeCurrentBtn.textContent = '♡ Save';
    return;
  }
  const isLiked = state.likedSongs.some((t) => t.videoId === state.currentTrack.videoId);
  likeCurrentBtn.textContent = isLiked ? '♥ Saved' : '♡ Save';
}

likeCurrentBtn.addEventListener('click', async () => {
  if (!state.currentTrack) return;
  if (!state.authToken) {
    authModal.classList.remove('hidden');
    return;
  }
  const res = await fetch('/api/user/like', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${state.authToken}`
    },
    body: JSON.stringify({ track: state.currentTrack })
  });
  if (res.ok) {
    const data = await res.json();
    state.likedSongs = data.likedSongs || [];
    renderLikedSongs();
    updateLikeButtonState();
  }
});

savePlaylistCurrentBtn.addEventListener('click', async () => {
  if (!state.currentTrack) return;
  if (!state.authToken) {
    authModal.classList.remove('hidden');
    return;
  }
  if (state.playlists.length === 0) {
    const name = prompt('Create a new playlist name:');
    if (!name) return;
    const createRes = await fetch('/api/user/playlists', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${state.authToken}`
      },
      body: JSON.stringify({ name })
    });
    if (createRes.ok) {
      const d = await createRes.json();
      state.playlists = d.playlists;
    }
  }
  if (state.playlists.length === 0) return;
  const target = state.playlists[0];
  const res = await fetch(`/api/user/playlists/${target.id}/tracks`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${state.authToken}`
    },
    body: JSON.stringify({ track: state.currentTrack })
  });
  if (res.ok) {
    const data = await res.json();
    state.playlists = data.playlists || [];
    renderPlaylists();
    alert(`Saved to "${target.name}"!`);
  }
});

createPlaylistForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.authToken) {
    authModal.classList.remove('hidden');
    return;
  }
  const name = newPlaylistNameInput.value.trim();
  if (!name) return;
  const res = await fetch('/api/user/playlists', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${state.authToken}`
    },
    body: JSON.stringify({ name })
  });
  if (res.ok) {
    const data = await res.json();
    state.playlists = data.playlists || [];
    newPlaylistNameInput.value = '';
    renderPlaylists();
  }
});

function renderLikedSongs() {
  likedCount.textContent = state.likedSongs.length;
  likedList.innerHTML = '';
  state.likedSongs.forEach((track) => {
    const li = createTrackItemElement(track, {
      subtitle: track.channelTitle,
      actions: [
        {
          label: 'Play',
          className: 'btn btn-primary btn-xs',
          onClick: () => {
            state.audioUnlocked = true;
            autoplayBanner.classList.add('hidden');
            sendWs({ type: 'track_change', track, currentTime: 0, isPlaying: true });
          }
        },
        {
          label: '+ Queue',
          className: 'btn btn-secondary btn-xs',
          onClick: () => sendWs({ type: 'queue_add', track })
        }
      ]
    });
    likedList.appendChild(li);
  });
}

function renderPlaylists() {
  playlistsContainer.innerHTML = '';
  state.playlists.forEach((pl) => {
    const div = document.createElement('div');
    div.className = 'playlist-card';
    div.innerHTML = `
      <div class="playlist-card-header">
        <div>
          <div class="playlist-card-title">${pl.name}</div>
          <div class="playlist-card-sub">${pl.tracks.length} tracks</div>
        </div>
        <button class="btn btn-primary btn-xs" type="button">Play All</button>
      </div>
    `;
    div.querySelector('button').addEventListener('click', () => {
      if (pl.tracks.length === 0) return;
      state.audioUnlocked = true;
      autoplayBanner.classList.add('hidden');
      const [first, ...rest] = pl.tracks;
      sendWs({ type: 'track_change', track: first, currentTime: 0, isPlaying: true });
      rest.forEach((t) => sendWs({ type: 'queue_add', track: t }));
    });
    playlistsContainer.appendChild(div);
  });
}
// ---------------------------------------------------------------------------
window.onYouTubeIframeAPIReady = function () {
  if (!state.roomId) return;

  state.player = new YT.Player('yt-player', {
    height: '100%',
    width: '100%',
    playerVars: {
      autoplay: 0,
      controls: 1,
      rel: 0,
      modestbranding: 1,
      playsinline: 1 // Required for inline playback on iOS Safari
    },
    events: {
      onReady: () => {
        state.playerReady = true;
        if (state.currentTrack) {
          applyRemotePlayback({
            track: state.currentTrack,
            currentTime: getExpectedRoomTime(),
            isPlaying: state.isPlaying,
            serverTimestamp: Date.now()
          });
        }
      },
      onStateChange: handlePlayerStateChange
    }
  });
};

function handlePlayerStateChange(event) {
  if (!state.playerReady) return;

  // If the user manually pressed Play in the YouTube iframe, mark audio unlocked
  if (event.data === YT.PlayerState.PLAYING && !state.audioUnlocked) {
    state.audioUnlocked = true;
    autoplayBanner.classList.add('hidden');
  }

  if (state.isApplyingRemoteState) return;

  const currentTime = state.player.getCurrentTime() || 0;

  if (event.data === YT.PlayerState.PLAYING) {
    // Detect if the user scrubbed/seeked before hitting play
    if (Math.abs(currentTime - state.lastKnownPlayerTime) > 1.5) {
      sendWs({ type: 'seek', currentTime });
    }
    sendWs({ type: 'play', currentTime });
  } else if (event.data === YT.PlayerState.PAUSED) {
    sendWs({ type: 'pause', currentTime });
  } else if (event.data === YT.PlayerState.ENDED) {
    // Advance shared queue when a track finishes
    sendWs({ type: 'queue_play_next' });
  }

  state.lastKnownPlayerTime = currentTime;
}

// ---------------------------------------------------------------------------
// Mobile & Browser Autoplay Unlock
// ---------------------------------------------------------------------------
unlockAudioBtn.addEventListener('click', () => {
  state.audioUnlocked = true;
  autoplayBanner.classList.add('hidden');

  if (state.playerReady && state.currentTrack) {
    // Unmute and trigger play synchronously inside the user gesture to satisfy browser autoplay
    if (typeof state.player.unMute === 'function') {
      state.player.unMute();
    }
    if (state.isPlaying) {
      state.player.playVideo();
    }
    sendWs({ type: 'request_sync' });
  }
});

// ---------------------------------------------------------------------------
// WebSocket Connection & Real-Time Sync
// ---------------------------------------------------------------------------
function connectWebSocket() {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${protocol}//${window.location.host}`;

  setConnectionStatus('connecting', 'Connecting...');
  const ws = new WebSocket(wsUrl);
  state.ws = ws;

  ws.addEventListener('open', () => {
    setConnectionStatus('connected', 'Connected');
    sendWs({
      type: 'join',
      roomId: state.roomId,
      name: state.displayName
    });

    // Keep WebSocket alive on platforms like Render (prevents 60s idle timeout)
    clearInterval(state.heartbeatTimer);
    state.heartbeatTimer = setInterval(() => {
      sendWs({ type: 'ping' });
    }, 25000);
  });

  ws.addEventListener('message', (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    handleServerMessage(msg);
  });

  ws.addEventListener('close', () => {
    clearInterval(state.heartbeatTimer);
    setConnectionStatus('disconnected', 'Reconnecting...');
    setTimeout(connectWebSocket, 2500);
  });
}

function sendWs(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  }
}

function setConnectionStatus(status, label) {
  connectionStatus.className = `status-pill status-${status}`;
  connectionStatus.textContent = label;
}

// ---------------------------------------------------------------------------
// Sync Logic & Latency Compensation
// ---------------------------------------------------------------------------
/**
 * Computes the expected playback position in seconds, compensating for
 * network transit time since `lastServerTimestamp` when the room is playing.
 */
function getExpectedRoomTime() {
  if (!state.currentTrack) return 0;
  if (!state.isPlaying) return state.lastSyncedTime;
  const elapsedSeconds = Math.max(0, (Date.now() - state.lastServerTimestamp) / 1000);
  return state.lastSyncedTime + elapsedSeconds;
}

function updateRoomClock(currentTime, isPlaying, serverTimestamp) {
  state.lastSyncedTime = Number(currentTime) || 0;
  state.isPlaying = Boolean(isPlaying);
  state.lastServerTimestamp = serverTimestamp || Date.now();
}

function handleServerMessage(msg) {
  switch (msg.type) {
    case 'room_state': {
      if (msg.clientId) state.clientId = msg.clientId;
      renderParticipants(msg.participants || []);
      renderQueue(msg.queue || []);

      if (msg.currentTrack) {
        updateRoomClock(msg.currentTime, msg.isPlaying, msg.serverTimestamp);
        applyRemotePlayback({
          track: msg.currentTrack,
          currentTime: getExpectedRoomTime(),
          isPlaying: msg.isPlaying,
          serverTimestamp: msg.serverTimestamp
        });
      }
      break;
    }

    case 'participants_update': {
      renderParticipants(msg.participants || []);
      break;
    }

    case 'queue_update': {
      renderQueue(msg.queue || []);
      break;
    }

    case 'track_change': {
      updateRoomClock(msg.currentTime, msg.isPlaying, msg.serverTimestamp);
      applyRemotePlayback({
        track: msg.track,
        currentTime: getExpectedRoomTime(),
        isPlaying: msg.isPlaying,
        serverTimestamp: msg.serverTimestamp
      });
      break;
    }

    case 'play': {
      updateRoomClock(msg.currentTime, true, msg.serverTimestamp);
      applyRemotePlayback({
        track: state.currentTrack,
        currentTime: getExpectedRoomTime(),
        isPlaying: true,
        serverTimestamp: msg.serverTimestamp
      });
      break;
    }

    case 'pause': {
      updateRoomClock(msg.currentTime, false, msg.serverTimestamp);
      applyRemotePlayback({
        track: state.currentTrack,
        currentTime: msg.currentTime,
        isPlaying: false,
        serverTimestamp: msg.serverTimestamp
      });
      break;
    }

    case 'seek': {
      updateRoomClock(msg.currentTime, msg.isPlaying, msg.serverTimestamp);
      applyRemotePlayback({
        track: state.currentTrack,
        currentTime: getExpectedRoomTime(),
        isPlaying: msg.isPlaying,
        serverTimestamp: msg.serverTimestamp
      });
      break;
    }

    default:
      break;
  }
}

function applyRemotePlayback({ track, currentTime, isPlaying }) {
  if (!track || !track.videoId) return;

  const isNewTrack = !state.currentTrack || state.currentTrack.videoId !== track.videoId;
  state.currentTrack = track;

  playerPlaceholder.classList.add('hidden');
  nowPlayingTitle.textContent = track.title;
  nowPlayingChannel.textContent = track.channelTitle || '';

  // Update Audio-Only music card & Like button
  audioCoverArt.src = track.thumbnail || '';
  audioCardTitle.textContent = track.title;
  audioCardChannel.textContent = track.channelTitle || '';
  audioOnlyCard.classList.toggle('hidden', !state.audioOnly);
  playPauseBtn.disabled = false;
  playPauseBtn.textContent = isPlaying ? 'Pause' : 'Play';
  updateLikeButtonState();
  updateMediaSession(track, isPlaying);

  if (!state.playerReady) return;

  state.isApplyingRemoteState = true;

  if (isNewTrack) {
    if (isPlaying && state.audioUnlocked) {
      state.player.loadVideoById({ videoId: track.videoId, startSeconds: currentTime });
    } else {
      state.player.cueVideoById({ videoId: track.videoId, startSeconds: currentTime });
    }
  } else {
    const playerTime = state.player.getCurrentTime() || 0;
    if (Math.abs(playerTime - currentTime) > DRIFT_THRESHOLD_SECONDS) {
      state.player.seekTo(currentTime, true);
    }

    if (isPlaying) {
      if (state.audioUnlocked) {
        state.player.playVideo();
      } else {
        // Prompt user to tap if autoplay hasn't been unlocked yet
        autoplayBanner.classList.remove('hidden');
      }
    } else {
      state.player.pauseVideo();
    }
  }

  syncStatusText.textContent = isPlaying ? 'Synced' : 'Paused';

  // Release guard after YouTube IFrame processes the command
  setTimeout(() => {
    state.isApplyingRemoteState = false;
  }, 600);
}

// Gentle periodic drift check: only seeks when drift exceeds ~0.5s
function startDriftCheckLoop() {
  setInterval(() => {
    if (
      !state.playerReady ||
      !state.currentTrack ||
      !state.isPlaying ||
      !state.audioUnlocked ||
      state.isApplyingRemoteState
    ) {
      return;
    }

    const playerState = state.player.getPlayerState();
    if (playerState !== YT.PlayerState.PLAYING) return;

    const actualTime = state.player.getCurrentTime() || 0;
    const expectedTime = getExpectedRoomTime();
    const drift = Math.abs(actualTime - expectedTime);

    state.lastKnownPlayerTime = actualTime;

    if (drift > DRIFT_THRESHOLD_SECONDS) {
      state.isApplyingRemoteState = true;
      state.player.seekTo(expectedTime, true);
      syncStatusText.textContent = `Re-synced (${drift.toFixed(1)}s drift)`;
      setTimeout(() => {
        state.isApplyingRemoteState = false;
      }, 600);
    } else {
      syncStatusText.textContent = 'Synced';
    }
  }, DRIFT_CHECK_INTERVAL_MS);
}

// ---------------------------------------------------------------------------
// Participants & Shared Queue Rendering
// ---------------------------------------------------------------------------
function renderParticipants(participants) {
  participantCount.textContent = participants.length;
  participantsList.innerHTML = '';

  participants.forEach((p) => {
    const li = document.createElement('li');
    const isSelf = p.id === state.clientId;
    li.className = `participant-chip${isSelf ? ' is-self' : ''}`;
    li.textContent = isSelf ? `${p.name} (You)` : p.name;
    participantsList.appendChild(li);
  });
}

// Lock-screen / Notification Media Controls (Media Session API)
function updateMediaSession(track, isPlaying) {
  if (!('mediaSession' in navigator) || !track) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: track.title || 'SyncTube',
    artist: track.channelTitle || 'Music',
    artwork: track.thumbnail ? [{ src: track.thumbnail, sizes: '320x180', type: 'image/jpeg' }] : []
  });
  navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';

  navigator.mediaSession.setActionHandler('play', () => {
    if (!state.isPlaying) playPauseBtn.click();
  });
  navigator.mediaSession.setActionHandler('pause', () => {
    if (state.isPlaying) playPauseBtn.click();
  });
  navigator.mediaSession.setActionHandler('nexttrack', () => {
    sendWs({ type: 'queue_play_next' });
  });
}

// Custom Music Controls: Play/Pause, Seek, Next, and Progress Timer
function formatTime(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${rem < 10 ? '0' : ''}${rem}`;
}

playPauseBtn.addEventListener('click', () => {
  if (!state.playerReady || !state.currentTrack) return;
  state.audioUnlocked = true;
  autoplayBanner.classList.add('hidden');
  const currentTime = state.player.getCurrentTime() || 0;
  if (state.isPlaying) {
    state.isPlaying = false;
    state.player.pauseVideo();
    playPauseBtn.textContent = 'Play';
    sendWs({ type: 'pause', currentTime });
  } else {
    state.isPlaying = true;
    state.player.playVideo();
    playPauseBtn.textContent = 'Pause';
    sendWs({ type: 'play', currentTime });
  }
});

nextTrackBtn.addEventListener('click', () => {
  sendWs({ type: 'queue_play_next' });
});

seekSlider.addEventListener('change', () => {
  if (!state.playerReady || !state.currentTrack) return;
  const targetTime = Number(seekSlider.value) || 0;
  state.player.seekTo(targetTime, true);
  sendWs({ type: 'seek', currentTime: targetTime });
});

setInterval(() => {
  if (!state.playerReady || !state.currentTrack) return;
  const dur = state.player.getDuration() || 0;
  const cur = state.player.getCurrentTime() || 0;
  if (dur > 0) {
    seekSlider.max = Math.floor(dur);
    seekSlider.value = Math.floor(cur);
    timeCurrentEl.textContent = formatTime(cur);
    timeDurationEl.textContent = formatTime(dur);
  }
  playPauseBtn.textContent = state.isPlaying ? 'Pause' : 'Play';
}, 1000);

function renderQueue(queue) {
  queueCount.textContent = queue.length;
  playNextBtn.disabled = queue.length === 0;
  nextTrackBtn.disabled = queue.length === 0;
  queueList.innerHTML = '';

  if (queue.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'search-status';
    empty.textContent = 'Queue is empty. Search and add tracks above.';
    queueList.appendChild(empty);
    return;
  }

  queue.forEach((item) => {
    const li = createTrackItemElement(item, {
      subtitle: `Added by ${item.addedBy || 'Guest'}`,
      actions: [
        {
          label: 'Play',
          className: 'btn btn-primary btn-xs',
          onClick: () => {
            sendWs({ type: 'queue_remove', queueItemId: item.id });
            sendWs({ type: 'track_change', track: item, currentTime: 0, isPlaying: true });
          }
        },
        {
          label: 'Remove',
          className: 'btn btn-secondary btn-xs',
          onClick: () => sendWs({ type: 'queue_remove', queueItemId: item.id })
        }
      ]
    });
    queueList.appendChild(li);
  });
}

playNextBtn.addEventListener('click', () => {
  sendWs({ type: 'queue_play_next' });
});

// ---------------------------------------------------------------------------
// YouTube Track Search (Debounced + Cached)
// ---------------------------------------------------------------------------
let searchTimer = null;

searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  const query = searchInput.value.trim();

  if (!query) {
    searchStatus.textContent = '';
    searchResultsList.innerHTML = '';
    return;
  }

  searchTimer = setTimeout(() => performSearch(query), SEARCH_DEBOUNCE_MS);
});

async function performSearch(query) {
  const cacheKey = query.toLowerCase();
  if (state.searchCache.has(cacheKey)) {
    renderSearchResults(state.searchCache.get(cacheKey), true);
    return;
  }

  searchStatus.textContent = 'Searching...';

  try {
    const res = await fetch(`/api/search?q=${encodeURIComponent(query)}`);
    const data = await res.json();

    if (!res.ok) {
      searchStatus.textContent = data.error || 'Search failed.';
      return;
    }

    state.searchCache.set(cacheKey, data.results || []);
    renderSearchResults(data.results || [], data.cached);
  } catch {
    searchStatus.textContent = 'Network error while searching.';
  }
}

function formatViews(count) {
  if (!count) return '';
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M views`;
  if (count >= 1_000) return `${Math.floor(count / 1_000)}K views`;
  return `${count} views`;
}

function renderSearchResults(results, fromCache) {
  searchResultsList.innerHTML = '';

  if (results.length === 0) {
    searchStatus.textContent = 'No embeddable music found.';
    return;
  }

  searchStatus.textContent = fromCache ? 'Showing cached results' : `${results.length} music results`;

  results.forEach((track) => {
    const views = formatViews(track.viewCount);
    const sub = views ? `${track.channelTitle} • ${views}` : track.channelTitle;
    const li = createTrackItemElement(track, {
      subtitle: sub,
      actions: [
        {
          label: 'Play Now',
          className: 'btn btn-primary btn-xs',
          onClick: () => {
            state.audioUnlocked = true;
            autoplayBanner.classList.add('hidden');
            sendWs({ type: 'track_change', track, currentTime: 0, isPlaying: true });
          }
        },
        {
          label: '+ Queue',
          className: 'btn btn-secondary btn-xs',
          onClick: () => sendWs({ type: 'queue_add', track })
        }
      ]
    });
    searchResultsList.appendChild(li);
  });
}

function createTrackItemElement(track, { subtitle, actions }) {
  const li = document.createElement('li');
  li.className = 'track-item';

  const img = document.createElement('img');
  img.className = 'track-thumb';
  img.src = track.thumbnail || '';
  img.alt = track.title;

  const info = document.createElement('div');
  info.className = 'track-info';

  const title = document.createElement('div');
  title.className = 'track-info-title';
  title.textContent = track.title;

  const sub = document.createElement('div');
  sub.className = 'track-info-sub';
  sub.textContent = subtitle || '';

  info.appendChild(title);
  info.appendChild(sub);

  const actionsDiv = document.createElement('div');
  actionsDiv.className = 'track-actions';

  actions.forEach((act) => {
    const btn = document.createElement('button');
    btn.className = act.className;
    btn.textContent = act.label;
    btn.addEventListener('click', act.onClick);
    actionsDiv.appendChild(btn);
  });

  li.appendChild(img);
  li.appendChild(info);
  li.appendChild(actionsDiv);
  return li;
}

init();
