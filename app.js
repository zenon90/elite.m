// ELITE EMPIRE - Hybrid Storage Engine:
// 1) GitHub (zenon90/elite.storage): Accounts, Media, Files, Archived Messages, News, Admin Posts, Settings
// 2) Firebase RTDB: Live Messages, Live Statuses/Stories, Online Presence, GitHub Token Sync + Auto-Prune
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getDatabase,
  ref,
  get,
  set,
  update,
  remove,
  push,
  onValue,
  onChildAdded,
  query,
  limitToLast
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";

const firebaseConfig = {
  apiKey: "AIzaSyAos4Ozh2jgsPLOj7RXp8mmdOdhuSM1wCM",
  authDomain: "elite-20b16.firebaseapp.com",
  databaseURL: "https://elite-20b16-default-rtdb.firebaseio.com",
  projectId: "elite-20b16",
  storageBucket: "elite-20b16.firebasestorage.app",
  messagingSenderId: "977157837636",
  appId: "1:977157837636:web:f153e2b8c7f77f6e547d11",
  measurementId: "G-TYJ92CBJ3K"
};

const fbApp = initializeApp(firebaseConfig);
const fbDb = getDatabase(fbApp);

// GitHub Cold/Bulk Storage Repository
const GH_OWNER = "zenon90";
const GH_REPO = "elite.storage";
const GH_BRANCH = "main";

// Firebase Hot/Realtime Limits (Keep Free Tier Clean)
const FB_MAX_RECENT_MSGS_PER_ROOM = 30;
const FB_STATUS_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const FB_PRESENCE_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours stale cleanup

export const RANK_HIERARCHY = [
  "اللورد",
  "نواب اللورد",
  "بالاتينا",
  "نائب بالاتينا",
  "الماركيز",
  "نواب الماركيز",
  "المارشال",
  "المستشار",
  "نواب المستشار",
  "الچيروسي",
  "نواب الچيروسي",
  "الملك",
  "نواب الملك",
  "الدوق",
  "نواب الدوق",
  "الأدميرال",
  "نواب الأدميرال",
  "عميد",
  "تشيبوكاي",
  "ملازم",
  "حامل بيرق",
  "حامل راية",
  "متدرب"
];

function escapeHTML(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeSafeUrl(url) {
  try {
    const parsed = new URL(String(url));
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
  } catch {}
  return "";
}

export function hasRankOrAbove(userRank, minRank) {
  const userIdx = RANK_HIERARCHY.indexOf(userRank);
  const minIdx = RANK_HIERARCHY.indexOf(minRank);
  if (userIdx === -1) return false;
  return userIdx <= minIdx;
}

export function isDeveloperUser(user) {
  if (!user) return false;
  return user.role === "developer" || String(user.phone) === "201117092028";
}

export function getCurrentUser() {
  try {
    return JSON.parse(localStorage.getItem("elite_user")) || null;
  } catch {
    return null;
  }
}

export function setCurrentUser(userObj) {
  if (!userObj) {
    localStorage.removeItem("elite_user");
  } else {
    localStorage.setItem("elite_user", JSON.stringify(userObj));
  }
}

// ============================================================================
// 1. FIREBASE CLOUD SYNC FOR GITHUB TOKEN
// ============================================================================
let tokenSyncPromise = null;

export async function syncGitHubTokenFromCloud(force = false) {
  const localTok = localStorage.getItem("elite_gh_token");
  if (localTok && !force) return localTok;

  if (!tokenSyncPromise || force) {
    tokenSyncPromise = (async () => {
      try {
        const snap = await get(ref(fbDb, "config/githubToken"));
        if (snap.exists() && snap.val()) {
          const cloudTok = String(snap.val()).trim();
          localStorage.setItem("elite_gh_token", cloudTok);
          return cloudTok;
        } else {
          localStorage.removeItem("elite_gh_token");
          return "";
        }
      } catch {
        return localStorage.getItem("elite_gh_token") || "";
      }
    })();
  }
  return tokenSyncPromise;
}

export async function saveGitHubTokenToCloud(token) {
  const clean = String(token || "").trim();
  if (!clean) throw new Error("يرجى إدخال المفتاح أولاً.");
  await set(ref(fbDb, "config/githubToken"), clean);
  localStorage.setItem("elite_gh_token", clean);
  tokenSyncPromise = Promise.resolve(clean);
  return clean;
}

export async function deleteGitHubTokenFromCloud() {
  await remove(ref(fbDb, "config/githubToken"));
  localStorage.removeItem("elite_gh_token");
  tokenSyncPromise = Promise.resolve("");
}

export function getSavedGitHubToken() {
  return localStorage.getItem("elite_gh_token") || "";
}

// ============================================================================
// 2. GITHUB BULK STORAGE ENGINE (zenon90/elite.storage)
//    Accounts, Media, Files, Archived Messages, News, Posts, Settings
// ============================================================================
const memCache = new Map();
const shaCache = new Map();
const CACHE_TTL = 4000;

function encodeBase64UTF8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function decodeBase64UTF8(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function fetchLatestFileSha(cleanPath, headers) {
  const check = await fetch(
    `https://api.github.com/repos/${GH_OWNER}/${GH_REPO}/contents/${cleanPath}?ref=${GH_BRANCH}&t=${Date.now()}`,
    { headers }
  );
  if (check.ok) {
    const info = await check.json();
    if (info.sha) {
      shaCache.set(cleanPath, info.sha);
      return info.sha;
    }
  } else if (check.status === 404) {
    shaCache.delete(cleanPath);
    return null;
  }
  return null;
}

export async function ghGet(path, forceFresh = false) {
  const cleanPath = `db/${path.replace(/^\/+|\/+$/g, "")}.json`;
  const cached = memCache.get(cleanPath);
  if (!forceFresh && cached && Date.now() - cached.time < CACHE_TTL) {
    return cached.data;
  }

  const token = await syncGitHubTokenFromCloud(false);
  const headers = { Accept: "application/vnd.github+json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    const res = await fetch(
      `https://api.github.com/repos/${GH_OWNER}/${GH_REPO}/contents/${cleanPath}?ref=${GH_BRANCH}&t=${Date.now()}`,
      { headers }
    );
    if (res.status === 404) {
      shaCache.delete(cleanPath);
      memCache.set(cleanPath, { data: null, time: Date.now() });
      return null;
    }
    if (!res.ok) {
      const localFallback = localStorage.getItem(`elite_cache_${cleanPath}`);
      return localFallback ? JSON.parse(localFallback) : null;
    }
    const json = await res.json();
    if (json.sha) shaCache.set(cleanPath, json.sha);
    const parsed = json.content ? JSON.parse(decodeBase64UTF8(json.content)) : null;
    memCache.set(cleanPath, { data: parsed, time: Date.now() });
    try {
      localStorage.setItem(`elite_cache_${cleanPath}`, JSON.stringify(parsed));
    } catch {}
    return parsed;
  } catch {
    const localFallback = localStorage.getItem(`elite_cache_${cleanPath}`);
    return localFallback ? JSON.parse(localFallback) : null;
  }
}

export async function ghSet(path, data) {
  const cleanPath = `db/${path.replace(/^\/+|\/+$/g, "")}.json`;
  const token = await syncGitHubTokenFromCloud(false);
  if (!token) throw new Error("مفتاح GitHub غير مفعل. يرجى وضعه وتشغيله من لوحة تحكم المطور.");

  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json"
  };

  const encodedContent = encodeBase64UTF8(JSON.stringify(data, null, 2));

  const attemptPut = async (sha) => {
    const body = {
      message: `Update ${cleanPath}`,
      content: encodedContent,
      branch: GH_BRANCH
    };
    if (sha) body.sha = sha;
    return fetch(`https://api.github.com/repos/${GH_OWNER}/${GH_REPO}/contents/${cleanPath}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(body)
    });
  };

  let sha = shaCache.get(cleanPath) || (await fetchLatestFileSha(cleanPath, headers));
  let putRes = await attemptPut(sha);

  if (putRes.status === 409 || putRes.status === 422) {
    shaCache.delete(cleanPath);
    sha = await fetchLatestFileSha(cleanPath, headers);
    putRes = await attemptPut(sha);
  }

  if (!putRes.ok) {
    const errText = await putRes.text();
    throw new Error(`فشل الحفظ في GitHub (${putRes.status}): ${errText}`);
  }

  const resJson = await putRes.json();
  if (resJson.content?.sha) shaCache.set(cleanPath, resJson.content.sha);

  memCache.set(cleanPath, { data, time: Date.now() });
  try {
    localStorage.setItem(`elite_cache_${cleanPath}`, JSON.stringify(data));
  } catch {}
  return data;
}

export async function uploadMediaToGitHub(file, folder = "general") {
  const token = await syncGitHubTokenFromCloud(false);
  if (!token) throw new Error("يرجى وضع مفتاح GitHub وتشغيله في لوحة تحكم المطور أولاً.");

  if (file.size > 24 * 1024 * 1024) {
    throw new Error("حجم الملف يتجاوز الحد الأقصى المسموح به (24 ميجابايت).");
  }

  const ext = (file.name.split(".").pop() || "bin").replace(/[^a-zA-Z0-9]/g, "").toLowerCase() || "bin";
  const safeName = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
  const fullPath = `media/${folder}/${safeName}`;

  const base64Content = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });

  const res = await fetch(`https://api.github.com/repos/${GH_OWNER}/${GH_REPO}/contents/${fullPath}`, {
    method: "PUT",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      message: `Upload ${fullPath}`,
      content: base64Content,
      branch: GH_BRANCH
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`فشل الرفع (${res.status}): ${errText}`);
  }
  return `https://cdn.jsdelivr.net/gh/${GH_OWNER}/${GH_REPO}@${GH_BRANCH}/${fullPath}`;
}

export async function clearEntireStorageSpace() {
  const token = await syncGitHubTokenFromCloud(false);
  if (token) {
    const headers = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    };
    const treeRes = await fetch(`https://api.github.com/repos/${GH_OWNER}/${GH_REPO}/git/trees/${GH_BRANCH}?recursive=1`, { headers });
    if (treeRes.ok) {
      const treeData = await treeRes.json();
      const files = (treeData.tree || []).filter(
        item => item.type === "blob" && (item.path.startsWith("db/") || item.path.startsWith("media/"))
      );
      for (const file of files) {
        await fetch(`https://api.github.com/repos/${GH_OWNER}/${GH_REPO}/contents/${file.path}`, {
          method: "DELETE",
          headers,
          body: JSON.stringify({
            message: `Clear storage ${file.path}`,
            sha: file.sha,
            branch: GH_BRANCH
          })
        });
      }
    }
  }
  // Also purge ephemeral data from Firebase (keeping config/githubToken)
  try {
    await Promise.all([
      remove(ref(fbDb, "liveChats")),
      remove(ref(fbDb, "statuses")),
      remove(ref(fbDb, "presence"))
    ]);
  } catch {}

  memCache.clear();
  shaCache.clear();
  const keysToRemove = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith("elite_cache_")) keysToRemove.push(k);
  }
  keysToRemove.forEach(k => localStorage.removeItem(k));
}

// ============================================================================
// 3. FIREBASE REALTIME LAYER (Fast Messaging, Statuses & Auto-Archiving)
//    - Hot messages live in Firebase `liveChats/{roomId}` for instant delivery.
//    - Older messages beyond FB_MAX_RECENT_MSGS_PER_ROOM are archived to GitHub
//      `db/chats/{roomId}.json` and deleted from Firebase to save free quota.
//    - Statuses live in Firebase `statuses/{phone}/{statusId}` & auto-delete after 24h.
// ============================================================================

export async function sendRealtimeMessage(roomId, msgObj) {
  const cleanRoom = String(roomId).replace(/[.#$\[\]]/g, "_");
  const payload = {
    ...msgObj,
    timestamp: Number(msgObj.timestamp || Date.now()),
    read: Boolean(msgObj.read)
  };
  const msgRef = push(ref(fbDb, `liveChats/${cleanRoom}/messages`));
  payload.id = msgRef.key;
  await set(msgRef, payload);

  // Trigger background archiving so Firebase stays lightweight
  archiveOverflowMessagesToGitHub(cleanRoom).catch(() => {});
  return payload;
}

export function subscribeRealtimeMessages(roomId, onUpdate) {
  const cleanRoom = String(roomId).replace(/[.#$\[\]]/g, "_");
  const q = query(ref(fbDb, `liveChats/${cleanRoom}/messages`), limitToLast(FB_MAX_RECENT_MSGS_PER_ROOM));
  return onValue(q, (snap) => {
    const val = snap.exists() ? snap.val() : {};
    const list = Object.entries(val).map(([id, m]) => ({ id, ...m }));
    list.sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0));
    onUpdate(list);
  });
}

export async function markRealtimeMessagesRead(roomId, readerPhone) {
  const cleanRoom = String(roomId).replace(/[.#$\[\]]/g, "_");
  const snap = await get(ref(fbDb, `liveChats/${cleanRoom}/messages`));
  if (!snap.exists()) return;
  const updates = {};
  const msgs = snap.val() || {};
  for (const [id, m] of Object.entries(msgs)) {
    if (String(m.senderPhone) !== String(readerPhone) && !m.read) {
      updates[`liveChats/${cleanRoom}/messages/${id}/read`] = true;
    }
  }
  if (Object.keys(updates).length > 0) {
    await update(ref(fbDb), updates);
  }
}

export async function getArchivedChatHistory(roomId) {
  const cleanRoom = String(roomId).replace(/[.#$\[\]]/g, "_");
  const [ghRoom, fbSnap] = await Promise.all([
    ghGet(`chats/${cleanRoom}`),
    get(ref(fbDb, `liveChats/${cleanRoom}/messages`)).catch(() => null)
  ]);

  const archivedMsgs = ghRoom?.messages || {};
  const liveMsgs = fbSnap && fbSnap.exists() ? fbSnap.val() : {};
  const merged = { ...archivedMsgs, ...liveMsgs };
  return Object.entries(merged)
    .map(([id, m]) => ({ id, ...m }))
    .sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0));
}

export async function archiveOverflowMessagesToGitHub(roomId) {
  const cleanRoom = String(roomId).replace(/[.#$\[\]]/g, "_");
  const snap = await get(ref(fbDb, `liveChats/${cleanRoom}/messages`));
  if (!snap.exists()) return;

  const entries = Object.entries(snap.val() || {}).sort(
    (a, b) => Number(a[1].timestamp || 0) - Number(b[1].timestamp || 0)
  );

  if (entries.length <= FB_MAX_RECENT_MSGS_PER_ROOM) return;

  const overflow = entries.slice(0, entries.length - FB_MAX_RECENT_MSGS_PER_ROOM);
  const token = await syncGitHubTokenFromCloud(false);
  if (!token) return; // Keep in Firebase until GitHub token is configured

  const existingArchive = (await ghGet(`chats/${cleanRoom}`, true)) || { messages: {} };
  existingArchive.messages = existingArchive.messages || {};

  const fbDeletes = {};
  for (const [msgId, msgData] of overflow) {
    existingArchive.messages[msgId] = msgData;
    fbDeletes[`liveChats/${cleanRoom}/messages/${msgId}`] = null;
  }

  // Save to GitHub first, then delete from Firebase
  await ghSet(`chats/${cleanRoom}`, existingArchive);
  await update(ref(fbDb), fbDeletes);
}

// Realtime Statuses (Stories) - Stored in Firebase for instant access & auto-deleted after 24h
export async function publishRealtimeStatus(phone, statusObj) {
  const cleanPhone = String(phone).replace(/[.#$\[\]]/g, "_");
  const statusRef = push(ref(fbDb, `statuses/${cleanPhone}`));
  const payload = {
    ...statusObj,
    id: statusRef.key,
    phone: cleanPhone,
    timestamp: Date.now()
  };
  await set(statusRef, payload);
  return payload;
}

export function subscribeRealtimeStatuses(onUpdate) {
  return onValue(ref(fbDb, "statuses"), (snap) => {
    const now = Date.now();
    const raw = snap.exists() ? snap.val() : {};
    const activeByUser = {};
    const expiredUpdates = {};

    for (const [phone, userStatuses] of Object.entries(raw || {})) {
      for (const [sid, st] of Object.entries(userStatuses || {})) {
        if (now - Number(st.timestamp || 0) > FB_STATUS_TTL_MS) {
          expiredUpdates[`statuses/${phone}/${sid}`] = null;
        } else {
          if (!activeByUser[phone]) activeByUser[phone] = [];
          activeByUser[phone].push({ id: sid, ...st });
        }
      }
    }

    if (Object.keys(expiredUpdates).length > 0) {
      update(ref(fbDb), expiredUpdates).catch(() => {});
    }
    onUpdate(activeByUser);
  });
}

// ============================================================================
// 4. PRESENCE SYSTEM (Firebase RTDB + Automatic Stale Cleanup)
// ============================================================================
const livePresenceMap = new Map();
let presenceListenerStarted = false;

function ensurePresenceListener() {
  if (presenceListenerStarted) return;
  presenceListenerStarted = true;
  try {
    onValue(ref(fbDb, "presence"), (snap) => {
      if (!snap.exists()) return;
      const data = snap.val() || {};
      const now = Date.now();
      const staleCleanup = {};

      for (const [phone, ts] of Object.entries(data)) {
        const numTs = Number(ts || 0);
        livePresenceMap.set(String(phone), numTs);
        // Remove inactive presence entries older than 2 hours to save Firebase storage
        if (numTs > 0 && now - numTs > FB_PRESENCE_TTL_MS) {
          staleCleanup[`presence/${phone}`] = null;
        }
      }
      if (Object.keys(staleCleanup).length > 0) {
        update(ref(fbDb), staleCleanup).catch(() => {});
      }
    });
  } catch {}
}

export function formatPresenceText(userObj, viewerIsPrivileged = false) {
  if (!userObj) return "";
  ensurePresenceListener();
  if (userObj.hidePresence && !viewerIsPrivileged) return "";
  const phoneKey = String(userObj.phone || "");
  const rtdbSeen = livePresenceMap.get(phoneKey) || 0;
  const lastSeen = Math.max(Number(userObj.lastSeen || 0), rtdbSeen);
  if (!lastSeen) return "غير متصل";
  if (Date.now() - lastSeen <= 45000) return "متصل الآن";
  const d = new Date(lastSeen);
  const timeStr = d.toLocaleTimeString("ar-EG", { hour: "2-digit", minute: "2-digit" });
  const dateStr = d.toLocaleDateString("ar-EG", { month: "short", day: "numeric" });
  return `آخر ظهور ${dateStr} الساعة ${timeStr}`;
}

function startPresenceHeartbeat() {
  ensurePresenceListener();
  const user = getCurrentUser();
  if (!user || !user.phone) return;
  const cleanPhone = String(user.phone).replace(/[.#$\[\]]/g, "_");
  const beat = async () => {
    try {
      await set(ref(fbDb, `presence/${cleanPhone}`), Date.now());
    } catch {}
  };
  beat();
  setInterval(beat, 25000);
}

// ============================================================================
// 5. MEDIA, ICONS, LINK PREVIEWS & AUDIO
// ============================================================================
export function extractYouTubeId(url) {
  if (!url) return null;
  const s = String(url).trim();
  const patterns = [
    /youtube\.com\/shorts\/([a-zA-Z0-9_-]{11})/i,
    /youtube\.com\/watch\?v=([a-zA-Z0-9_-]{11})/i,
    /youtu\.be\/([a-zA-Z0-9_-]{11})/i,
    /youtube\.com\/embed\/([a-zA-Z0-9_-]{11})/i
  ];
  for (const p of patterns) {
    const m = s.match(p);
    if (m && m[1]) return m[1];
  }
  return null;
}

export function renderDesignMediaHTML(videoUrl, fallbackAvatar = "") {
  if (videoUrl) {
    const ytId = extractYouTubeId(videoUrl);
    if (ytId) {
      return `<div style="position:relative; width:100%; padding-top:145%; max-height:380px; border-radius:12px; overflow:hidden; background:#000; border:1px solid var(--gold-main);">
        <iframe src="https://www.youtube.com/embed/${ytId}?autoplay=1&loop=1&playlist=${ytId}&rel=0"
          style="position:absolute; inset:0; width:100%; height:100%; border:0;"
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
          allowfullscreen></iframe>
      </div>`;
    }
    const safeVideo = sanitizeSafeUrl(videoUrl);
    if (safeVideo) {
      return `<video src="${escapeHTML(safeVideo)}" controls autoplay loop playsinline preload="metadata" style="width:100%; border-radius:12px; max-height:300px; background:#000; border:1px solid var(--gold-main);"></video>`;
    }
  }
  if (fallbackAvatar) {
    const safeAvatar = sanitizeSafeUrl(fallbackAvatar);
    if (safeAvatar) {
      return `<img src="${escapeHTML(safeAvatar)}" style="width:100%; border-radius:12px; max-height:260px; object-fit:cover; border:1px solid var(--gold-main);">`;
    }
  }
  return "";
}

export function fleurSVG(cls = "fleur-emblem") {
  return `<svg class="${cls}" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
    <path d="M32 6 C27 16, 25 26, 29 36 L35 36 C39 26, 37 16, 32 6 Z"/>
    <path d="M27 36 C19 26, 9 27, 10 37 C11 43, 18 44, 24 40 L27 36 Z"/>
    <path d="M37 36 C45 26, 55 27, 54 37 C53 43, 46 44, 40 40 L37 36 Z"/>
    <rect x="20" y="38" width="24" height="4" rx="2"/>
    <path d="M28 42 L25 56 L32 52 L39 56 L36 42 Z"/>
  </svg>`;
}

export function neonIcon(name, cls = "neon-icon") {
  const icons = {
    home: `<path d="M3 10.5L12 3l9 7.5"/><path d="M5 9.5V20h14V9.5"/><path d="M9.5 20v-6h5v6"/>`,
    crown: `<path d="M3 18h18l-1.5-10-4.5 4-3-6-3 6-4.5-4L3 18z"/><path d="M4 21h16"/>`,
    shield: `<path d="M12 3l7 3v6c0 5-3.5 8.5-7 9-3.5-.5-7-4-7-9V6l7-3z"/><path d="M9 12l2 2 4-4"/>`,
    news: `<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/>`,
    admin: `<path d="M12 2l3 6 6.5.9-4.7 4.6 1.1 6.5L12 17l-5.9 3 1.1-6.5L2.5 8.9 9 8l3-6z"/>`,
    chat: `<path d="M4 5h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H8l-4 3V7a2 2 0 0 1 2-2z"/><path d="M8 10h8M8 14h5"/>`,
    settings: `<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.09a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>`,
    forms: `<path d="M7 3h10a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/><path d="M9 8h6M9 12h6M9 16h4"/>`,
    rules: `<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>`,
    bank: `<path d="M3 10l9-6 9 6"/><path d="M5 10v8M9 10v8M15 10v8M19 10v8"/><path d="M3 20h18"/>`,
    empire: `<path d="M12 2L4 7v10l8 5 8-5V7l-8-5z"/><circle cx="12" cy="12" r="3"/>`,
    dev: `<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>`,
    bot: `<rect x="4" y="7" width="16" height="12" rx="3"/><path d="M12 3v4"/><circle cx="9" cy="13" r="1.2"/><circle cx="15" cy="13" r="1.2"/><path d="M9 16h6"/>`,
    apk: `<path d="M12 3v12"/><polyline points="7 10 12 15 17 10"/><path d="M5 20h14"/>`,
    logout: `<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>`,
    login: `<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/>`,
    headphones: `<path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/>`,
    menu: `<line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/>`,
    trash: `<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/>`,
    user: `<circle cx="12" cy="8" r="4"/><path d="M4 20c1.5-4 5-6 8-6s6.5 2 8 6"/>`
  };
  return `<svg class="${cls}" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">${icons[name] || icons.crown}</svg>`;
}

export function infinityLoaderHTML(label = "") {
  return `<div class="infinity-loader-wrap">
    <div class="infinity-loader" aria-label="جاري التحميل">
      <span class="orb orb-gold"></span>
      <span class="orb orb-purple"></span>
    </div>
    ${label ? `<div style="margin-top:10px; font-size:13px; color:var(--text-muted);">${escapeHTML(label)}</div>` : ""}
  </div>`;
}

const previewCache = new Map();

export function extractFirstUrl(text) {
  if (!text) return null;
  const match = String(text).match(/https?:\/\/[^\s<>"']+/i);
  return match ? match[0] : null;
}

export async function buildLinkPreviewHTML(text) {
  const rawUrl = extractFirstUrl(text);
  const url = sanitizeSafeUrl(rawUrl);
  if (!url) return "";

  let meta = previewCache.get(url);
  if (!meta) {
    try {
      const res = await fetch(`https://api.microlink.io/?url=${encodeURIComponent(url)}`);
      if (res.ok) {
        const json = await res.json();
        if (json.status === "success" && json.data) {
          const rawImg = json.data.image?.url || json.data.logo?.url || "";
          meta = {
            title: json.data.title || new URL(url).hostname,
            description: json.data.description || url,
            image: sanitizeSafeUrl(rawImg),
            domain: new URL(url).hostname
          };
        }
      }
    } catch {}
    if (!meta) {
      try {
        const u = new URL(url);
        meta = { title: u.hostname, description: url, image: "", domain: u.hostname };
      } catch {
        return "";
      }
    }
    previewCache.set(url, meta);
  }

  return `<a href="${escapeHTML(url)}" target="_blank" rel="noopener noreferrer" class="link-preview-card">
    ${meta.image ? `<img src="${escapeHTML(meta.image)}" class="link-preview-img" alt="preview" loading="lazy">` : ""}
    <div class="link-preview-body">
      <div class="link-preview-domain">${escapeHTML(meta.domain)}</div>
      <div class="link-preview-title">${escapeHTML(meta.title)}</div>
      <div class="link-preview-desc">${escapeHTML(meta.description)}</div>
    </div>
  </a>`;
}

export function applyThemeMode() {
  document.body.classList.remove("light-mode");
  localStorage.setItem("elite_theme_mode", "dark");
}

function applyFavicon() {
  let link = document.querySelector("link[rel~='icon']");
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    document.head.appendChild(link);
  }
  const svgIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#090512"/><path d="M32 6 C27 16, 25 26, 29 36 L35 36 C39 26, 37 16, 32 6 Z M27 36 C19 26, 9 27, 10 37 C11 43, 18 44, 24 40 Z M37 36 C45 26, 55 27, 54 37 C53 43, 46 44, 40 40 Z M20 38 H44 V42 H20 Z M28 42 L25 56 L32 52 L39 56 L36 42 Z" fill="#ffd700"/></svg>`;
  link.href = `data:image/svg+xml,${encodeURIComponent(svgIcon)}`;
}

function initFloatingAudio() {
  const audio = new Audio("audio.mp3");
  audio.loop = true;
  const savedTime = parseFloat(sessionStorage.getItem("elite_audio_time") || "0");
  const isPaused = localStorage.getItem("elite_audio_paused") === "true";

  audio.addEventListener("loadedmetadata", () => {
    if (savedTime > 0 && Number.isFinite(audio.duration) && savedTime < audio.duration) {
      audio.currentTime = savedTime;
    }
  });

  const btn = document.createElement("button");
  btn.className = "floating-audio-btn";
  btn.title = "تشغيل / إيقاف الموسيقى";
  btn.innerHTML = neonIcon("headphones", "neon-icon");
  document.body.appendChild(btn);

  const updateState = () => {
    if (!audio.paused) {
      btn.classList.add("playing");
      btn.style.opacity = "1";
    } else {
      btn.classList.remove("playing");
      btn.style.opacity = "0.65";
    }
  };

  if (!isPaused) {
    audio.play().then(updateState).catch(() => {
      const unlock = () => {
        if (localStorage.getItem("elite_audio_paused") !== "true") {
          audio.play().then(updateState).catch(() => {});
        }
      };
      document.addEventListener("click", unlock, { once: true });
    });
  }

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (audio.paused) {
      localStorage.setItem("elite_audio_paused", "false");
      audio.play().then(updateState).catch(() => {});
    } else {
      localStorage.setItem("elite_audio_paused", "true");
      audio.pause();
      updateState();
    }
  });

  const savePosition = () => {
    if (!audio.paused) {
      sessionStorage.setItem("elite_audio_time", String(audio.currentTime || 0));
    }
  };
  setInterval(savePosition, 2000);
  window.addEventListener("pagehide", savePosition);
  window.addEventListener("beforeunload", savePosition);
}

// ============================================================================
// 6. AUTO-CLEANUP (Prunes Firebase Free Quota + Old GitHub Archives)
// ============================================================================
async function runAutoCleanup() {
  const lastRun = Number(localStorage.getItem("elite_last_cleanup") || 0);
  if (Date.now() - lastRun < 1800000) return; // Run at most every 30 mins
  localStorage.setItem("elite_last_cleanup", String(Date.now()));

  const now = Date.now();
  const sevenDays = 7 * 24 * 60 * 60 * 1000;
  const thirtyDays = 30 * 24 * 60 * 60 * 1000;

  // A) Clean Firebase Realtime Database (Statuses > 24h, Stale Presence > 2h, Overflow Chats)
  try {
    const [statusSnap, presenceSnap, liveChatsSnap] = await Promise.all([
      get(ref(fbDb, "statuses")).catch(() => null),
      get(ref(fbDb, "presence")).catch(() => null),
      get(ref(fbDb, "liveChats")).catch(() => null)
    ]);

    const fbUpdates = {};

    if (statusSnap && statusSnap.exists()) {
      for (const [phone, list] of Object.entries(statusSnap.val() || {})) {
        for (const [sid, st] of Object.entries(list || {})) {
          if (now - Number(st.timestamp || 0) > FB_STATUS_TTL_MS) {
            fbUpdates[`statuses/${phone}/${sid}`] = null;
          }
        }
      }
    }

    if (presenceSnap && presenceSnap.exists()) {
      for (const [phone, ts] of Object.entries(presenceSnap.val() || {})) {
        if (now - Number(ts || 0) > FB_PRESENCE_TTL_MS) {
          fbUpdates[`presence/${phone}`] = null;
        }
      }
    }

    if (Object.keys(fbUpdates).length > 0) {
      await update(ref(fbDb), fbUpdates);
    }

    if (liveChatsSnap && liveChatsSnap.exists()) {
      for (const roomId of Object.keys(liveChatsSnap.val() || {})) {
        await archiveOverflowMessagesToGitHub(roomId);
      }
    }
  } catch {}

  // B) Clean Old GitHub Archives (Archived Chats > 7d, News/Admin Posts > 30d)
  try {
    for (const feedKey of ["news", "adminPosts"]) {
      const posts = await ghGet(feedKey, true);
      if (posts) {
        let changed = false;
        for (const pid of Object.keys(posts)) {
          if (now - Number(posts[pid].timestamp || now) > thirtyDays) {
            delete posts[pid];
            changed = true;
          }
        }
        if (changed) await ghSet(feedKey, posts);
      }
    }

    const legacyChats = await ghGet("chats", true);
    if (legacyChats) {
      let changed = false;
      for (const roomId of Object.keys(legacyChats)) {
        const msgs = legacyChats[roomId]?.messages || {};
        for (const msgId of Object.keys(msgs)) {
          if (now - Number(msgs[msgId].timestamp || now) > sevenDays) {
            delete msgs[msgId];
            changed = true;
          }
        }
      }
      if (changed) await ghSet("chats", legacyChats);
    }
  } catch {}
}

// ============================================================================
// 7. LAYOUT & UNREAD BADGES
// ============================================================================
export function initLayout(activePage = "") {
  applyThemeMode();
  applyFavicon();
  syncGitHubTokenFromCloud(true).catch(() => {});

  const user = getCurrentUser();
  const isDev = isDeveloperUser(user);
  const isEmpireLeader = user && (isDev || user.isEmperor || user.isViceEmperor);
  const isRanked = user && user.rank && RANK_HIERARCHY.includes(user.rank);
  const isBannerOrAbove = isDev || isEmpireLeader || (user && hasRankOrAbove(user.rank, "حامل بيرق"));

  const topbarHTML = `
    <header class="topbar">
      <button class="menu-btn" id="openSidebarBtn" aria-label="القائمة">${neonIcon("menu", "neon-icon")}</button>
      <a href="index.html" class="brand-center">
        ${fleurSVG("fleur-emblem")}
        <span>ELITE</span>
        ${fleurSVG("fleur-emblem")}
      </a>
      <a href="${user ? "profile" : "auth"}" class="profile-avatar-btn" title="الملف الشخصي">
        ${user && user.avatar && sanitizeSafeUrl(user.avatar) ? `<img src="${escapeHTML(sanitizeSafeUrl(user.avatar))}" alt="avatar">` : fleurSVG("fleur-emblem")}
      </a>
    </header>
    <div class="sidebar-overlay" id="sidebarOverlay"></div>
    <aside class="sidebar" id="sidebarDrawer">
      <div class="sidebar-header">
        ${fleurSVG("fleur-emblem")}
        <span>قائمة ELITE</span>
        ${fleurSVG("fleur-emblem")}
      </div>
      <a href="index.html" class="nav-item ${activePage === "index" ? "active" : ""}">
        <span class="nav-item-label">${neonIcon("home")} الشاشة الرئيسية</span>
      </a>
      <a href="ranks" class="nav-item ${activePage === "ranks" ? "active" : ""}">
        <span class="nav-item-label">${neonIcon("crown")} الرتب</span>
      </a>
      <a href="guilds" class="nav-item ${activePage === "guilds" ? "active" : ""}">
        <span class="nav-item-label">${neonIcon("shield")} النقابات</span>
      </a>
      <a href="news" class="nav-item ${activePage === "news" ? "active" : ""}">
        <span class="nav-item-label">${neonIcon("news")} الصحيفة</span>
        <span class="unread-badge hidden" id="navNewsBadge">0</span>
      </a>
      ${isBannerOrAbove ? `<a href="admin" class="nav-item ${activePage === "admin" ? "active" : ""}">
        <span class="nav-item-label">${neonIcon("admin")} الأدمن</span>
        <span class="unread-badge hidden" id="navAdminBadge">0</span>
      </a>` : ""}
      <a href="chats" class="nav-item ${activePage === "chats" ? "active" : ""}">
        <span class="nav-item-label">${neonIcon("chat")} المحادثات</span>
        <span class="unread-badge hidden" id="navChatsBadge">0</span>
      </a>
      <a href="settings" class="nav-item ${activePage === "settings" ? "active" : ""}">
        <span class="nav-item-label">${neonIcon("settings")} الإعدادات</span>
      </a>
      ${(isRanked || isDev || isEmpireLeader) ? `<a href="forms" class="nav-item ${activePage === "forms" ? "active" : ""}">
        <span class="nav-item-label">${neonIcon("forms")} الإستمارات</span>
      </a>` : ""}
      <a href="rules" class="nav-item ${activePage === "rules" ? "active" : ""}">
        <span class="nav-item-label">${neonIcon("rules")} القوانين</span>
      </a>
      <a href="bank" class="nav-item ${activePage === "bank" ? "active" : ""}">
        <span class="nav-item-label">${neonIcon("bank")} البنك</span>
      </a>
      ${isEmpireLeader ? `<a href="empire-panel" class="nav-item ${activePage === "empire-panel" ? "active" : ""}">
        <span class="nav-item-label">${neonIcon("empire")} لوحة تحكم الإمبراطورية</span>
      </a>` : ""}
      ${isDev ? `<a href="dev-panel" class="nav-item ${activePage === "dev-panel" ? "active" : ""}">
        <span class="nav-item-label">${neonIcon("dev")} لوحة تحكم المطور</span>
      </a>` : ""}
      ${isDev ? `<a href="bot-panel" class="nav-item ${activePage === "bot-panel" ? "active" : ""}">
        <span class="nav-item-label">${neonIcon("bot")} لوحة تحكم البوت</span>
      </a>` : ""}
      <a href="#" id="downloadApkBtn" class="nav-item">
        <span class="nav-item-label">${neonIcon("apk")} تحميل التطبيق (APK)</span>
      </a>
      ${user ? `<a href="#" id="logoutBtn" class="nav-item" style="color:#ff6b6b;">
        <span class="nav-item-label">${neonIcon("logout")} تسجيل الخروج</span>
      </a>` : `<a href="auth" class="nav-item">
        <span class="nav-item-label">${neonIcon("login")} تسجيل الدخول</span>
      </a>`}
    </aside>
  `;

  const footerHTML = `
    <footer class="glass-footer">
        <a href="https://wa.me/201117092028" target="_blank" rel="noopener noreferrer" class="blackhole-section">
            <svg class="blackhole-svg" viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
                <ellipse cx="100" cy="100" rx="85" ry="26" fill="none" stroke="#e08aff" stroke-width="3" transform="rotate(-20 100 100)" />
                <ellipse cx="100" cy="100" rx="70" ry="20" fill="none" stroke="#b026ff" stroke-width="2" transform="rotate(-20 100 100)" />
                <circle cx="100" cy="100" r="36" fill="#000000" stroke="#d46bff" stroke-width="2.5" />
            </svg>
            <span class="dev-link-text">التواصل مع المطور للشكاوى و الإقتراحات</span>
        </a>
        <div class="copyright-text">جميع الحقوق محفوظة ELITE EMPIRE ☑</div>
    </footer>
  `;

  document.body.insertAdjacentHTML("afterbegin", topbarHTML);
  document.body.insertAdjacentHTML("beforeend", footerHTML);

  const openBtn = document.getElementById("openSidebarBtn");
  const overlay = document.getElementById("sidebarOverlay");
  const drawer = document.getElementById("sidebarDrawer");

  openBtn?.addEventListener("click", () => {
    drawer.classList.add("open");
    overlay.classList.add("active");
  });

  overlay?.addEventListener("click", () => {
    drawer.classList.remove("open");
    overlay.classList.remove("active");
  });

  document.getElementById("logoutBtn")?.addEventListener("click", (e) => {
    e.preventDefault();
    localStorage.removeItem("elite_user");
    window.location.href = "auth";
  });

  document.getElementById("downloadApkBtn")?.addEventListener("click", async (e) => {
    e.preventDefault();
    const apkData = await ghGet("settings/apkFile");
    const safeApkUrl = apkData && sanitizeSafeUrl(apkData.url);
    if (safeApkUrl) {
      const a = document.createElement("a");
      a.href = safeApkUrl;
      a.download = apkData.name || "ELITE_EMPIRE.apk";
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.click();
    } else {
      alert("لم يتم رفع ملف التطبيق APK بعد من قبل المطور.");
    }
  });

  initFloatingAudio();
  startPresenceHeartbeat();
  runAutoCleanup();
  updateUnreadBadges();
}

export async function updateUnreadBadges() {
  const user = getCurrentUser();
  if (!user) return;
  try {
    let unreadMsgs = 0;

    // 1) Check hot unread messages from Firebase Realtime Database
    try {
      const liveSnap = await get(ref(fbDb, "liveChats"));
      if (liveSnap.exists()) {
        const rooms = liveSnap.val() || {};
        for (const [roomId, roomData] of Object.entries(rooms)) {
          if (!roomId.includes(String(user.phone))) continue;
          const msgs = roomData?.messages || {};
          for (const m of Object.values(msgs)) {
            if (String(m.senderPhone) !== String(user.phone) && !m.read) unreadMsgs++;
          }
        }
      }
    } catch {}

    // 2) Fallback check for any unread messages in GitHub storage
    if (unreadMsgs === 0) {
      const chats = (await ghGet("chats")) || {};
      for (const roomId of Object.keys(chats)) {
        if (!roomId.includes(String(user.phone))) continue;
        const msgs = chats[roomId]?.messages || {};
        for (const m of Object.values(msgs)) {
          if (String(m.senderPhone) !== String(user.phone) && !m.read) unreadMsgs++;
        }
      }
    }

    const navChat = document.getElementById("navChatsBadge");
    const homeChat = document.getElementById("homeChatsBadge");
    [navChat, homeChat].forEach(el => {
      if (!el) return;
      if (unreadMsgs > 0) {
        el.textContent = String(unreadMsgs);
        el.classList.remove("hidden");
      } else {
        el.classList.add("hidden");
      }
    });

    const lastSeenNews = Number(localStorage.getItem("elite_seen_news") || 0);
    const news = (await ghGet("news")) || {};
    const newNewsCount = Object.values(news).filter(p => Number(p.timestamp || 0) > lastSeenNews).length;
    [document.getElementById("navNewsBadge"), document.getElementById("homeNewsBadge")].forEach(el => {
      if (!el) return;
      if (newNewsCount > 0) {
        el.textContent = String(newNewsCount);
        el.classList.remove("hidden");
      } else {
        el.classList.add("hidden");
      }
    });

    const lastSeenAdmin = Number(localStorage.getItem("elite_seen_admin") || 0);
    const adminPosts = (await ghGet("adminPosts")) || {};
    const newAdminCount = Object.values(adminPosts).filter(p => Number(p.timestamp || 0) > lastSeenAdmin).length;
    [document.getElementById("navAdminBadge"), document.getElementById("homeAdminBadge")].forEach(el => {
      if (!el) return;
      if (newAdminCount > 0) {
        el.textContent = String(newAdminCount);
        el.classList.remove("hidden");
      } else {
        el.classList.add("hidden");
      }
    });
  } catch {}
}

export { fbDb };
