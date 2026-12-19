// =========================================
// PeerDrop v5.3 — Manifest + On-Demand Video Pull,
// ManagedMediaSource / MSE Live Playback + RAM Blob Fallback
// =========================================

const CHUNK_SIZE = 128 * 1024;
const BUFFER_HIGH_WATER = 2 * 1024 * 1024;
const BUFFER_LOW_WATER = 512 * 1024;
const LARGE_FILE_THRESHOLD = 100 * 1024 * 1024;
const MAX_RECONNECT_ATTEMPTS = 4;
const LIVENESS_INTERVAL_MS = 12000;
const SCREEN_MAX_BITRATE = 1_500_000;
const PACKET_JSON = 0;
const PACKET_CHUNK = 1;

const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
const MediaSourceCtor = window.ManagedMediaSource || window.MediaSource || null;

let peer = null;
let myPeerId = null;
let conn = null;
let hostConns = [];
let pendingQueue = [];
let currentCall = null;
const peerCalls = new Map();
let localStream = null;
let roomId = null;
let keyBase64 = null;
let isHost = true;
let qrShared = false;
let wakeLock = null;
let reconnectAttempts = 0;
let livenessTimer = null;
let html5QrScanner = null;
let waitingWorker = null;

// Worker RPC bridge
let worker = null;
let workerSeq = 0;
const workerPending = new Map();
const activeObjectUrls = new Set();
const incomingFiles = {};
const activeTransfers = new Map();
const sharedFiles = new Map(); // On-demand manifest files held by sender

function ensureWorker() {
  if (worker) return worker;
  worker = new Worker("crypto-worker.js?v=5.3");
  worker.onmessage = (e) => {
    const { reqId, ok, error, ...rest } = e.data;
    const entry = workerPending.get(reqId);
    if (!entry) return;
    workerPending.delete(reqId);
    if (ok) entry.resolve(rest);
    else entry.reject(new Error(error || "Worker error"));
  };
  return worker;
}

function callWorker(payload, transfer = []) {
  const w = ensureWorker();
  const reqId = ++workerSeq;
  return new Promise((resolve, reject) => {
    workerPending.set(reqId, { resolve, reject });
    w.postMessage({ reqId, ...payload }, transfer);
  });
}

const peerConfig = {
  debug: 1,
  config: {
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
  },
};

// DOM
const el = (id) => document.getElementById(id);
const statusDot = el("statusDot");
const statusText = el("statusText");
const scanQrBtn = el("scanQrBtn");
const reconnectBtn = el("reconnectBtn");
const disconnectBtn = el("disconnectBtn");
const updateBanner = el("updateBanner");
const applyUpdateBtn = el("applyUpdateBtn");
const securityBanner = el("securityBanner");
const securityText = el("securityText");
const dismissSecurityBtn = el("dismissSecurityBtn");
const approvalBanner = el("approvalBanner");
const pendingQueueCount = el("pendingQueueCount");
const approvalText = el("approvalText");
const approveBtn = el("approveBtn");
const rejectBtn = el("rejectBtn");
const scannerModal = el("scannerModal");
const closeScannerBtn = el("closeScannerBtn");
const qrFileInput = el("qrFileInput");
const clientsCard = el("clientsCard");
const clientsCount = el("clientsCount");
const clientsList = el("clientsList");
const shareUrlInput = el("shareUrlInput");
const copyUrlBtn = el("copyUrlBtn");
const newRoomBtn = el("newRoomBtn");
const manualLinkInput = el("manualLinkInput");
const manualJoinBtn = el("manualJoinBtn");
const qrcodeEl = el("qrcode");
const pairCard = el("pairCard");
const textInput = el("textInput");
const sendTextBtn = el("sendTextBtn");
const pasteSendBtn = el("pasteSendBtn");
const fileInput = el("fileInput");
const manifestFileInput = el("manifestFileInput");
const streamFileInput = el("streamFileInput");
const shareScreenBtn = el("shareScreenBtn");
const directDiskToggle = el("directDiskToggle");
const dropZone = el("dropZone");
const streamSection = el("streamSection");
const streamTitle = el("streamTitle");
const remoteVideo = el("remoteVideo");
const localVideo = el("localVideo");
const closeStreamBtn = el("closeStreamBtn");
const feed = el("feed");
const emptyState = el("emptyState");
const clearFeedBtn = el("clearFeedBtn");
const themeBtn = el("themeBtn");
const wakeLockBtn = el("wakeLockBtn");

if (isIOS && directDiskToggle) {
  directDiskToggle.checked = false;
}

function setStatus(text, state = "waiting") {
  statusText.textContent = text;
  statusDot.className = "dot";
  if (state === "online") statusDot.classList.add("online");
  if (state === "error") statusDot.classList.add("error");
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (m) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[m]));
}

function linkify(text) {
  const escaped = escapeHtml(text);
  return escaped.replace(/(https?:\/\/[^\s]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
}

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(2) + " MB";
  return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";
}

function getDeviceLabel() {
  const ua = navigator.userAgent;
  if (/iPad/i.test(ua)) return "iPad";
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/Android/i.test(ua)) return "Android Device";
  if (/Windows/i.test(ua)) return "Windows PC";
  if (/Macintosh/i.test(ua)) return "Mac";
  return "Browser Device";
}

function getDeviceIcon(label) {
  if (/iPhone|Android/i.test(label)) return "📱";
  if (/iPad/i.test(label)) return "📲";
  if (/Windows|Mac/i.test(label)) return "💻";
  return "🌐";
}

function isConnAlive(c) {
  if (!c || c._closed) return false;
  const dcState = c.dataChannel?.readyState;
  if (dcState === "closed" || dcState === "closing") return false;
  return Boolean(c.open || dcState === "open" || dcState === "connecting" || dcState === undefined);
}

function isConnReadyToSend(c) {
  if (!c || c._closed) return false;
  const dcState = c.dataChannel?.readyState;
  return Boolean(c.open || dcState === "open");
}

function trackObjectUrl(url) {
  activeObjectUrls.add(url);
  return url;
}

function releaseObjectUrl(url) {
  if (url && activeObjectUrls.has(url)) {
    URL.revokeObjectURL(url);
    activeObjectUrls.delete(url);
  }
}

function releaseAllObjectUrls() {
  activeObjectUrls.forEach((u) => URL.revokeObjectURL(u));
  activeObjectUrls.clear();
}

// Service Worker registration & update toast
async function initServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register("./service.js");
    if (reg.waiting) {
      waitingWorker = reg.waiting;
      updateBanner.classList.remove("hidden");
    }
    reg.addEventListener("updatefound", () => {
      const installing = reg.installing;
      if (!installing) return;
      installing.addEventListener("statechange", () => {
        if (installing.state === "installed" && navigator.serviceWorker.controller) {
          waitingWorker = installing;
          updateBanner.classList.remove("hidden");
        }
      });
    });
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      location.reload();
    });
  } catch (e) {
    console.warn("SW register skipped:", e);
  }
}

applyUpdateBtn.addEventListener("click", () => {
  if (waitingWorker) {
    waitingWorker.postMessage({ type: "SKIP_WAITING" });
  } else {
    location.reload();
  }
});

// Scanner + Image Fallback
async function handleDecodedQrText(decodedText) {
  const idx = decodedText.indexOf("#room=");
  if (idx !== -1) {
    await closeQrScanner();
    location.hash = decodedText.slice(idx);
    location.reload();
  }
}

async function openQrScanner() {
  if (typeof Html5Qrcode === "undefined") {
    alert("QR scanner library unavailable. You can still upload a QR screenshot.");
    scannerModal.classList.remove("hidden");
    return;
  }
  scannerModal.classList.remove("hidden");
  html5QrScanner = new Html5Qrcode("qrReader");
  try {
    await html5QrScanner.start(
      { facingMode: "environment" },
      { fps: 10, qrbox: { width: 240, height: 240 } },
      handleDecodedQrText,
      () => {}
    );
  } catch (err) {
    console.warn("Camera unavailable, use screenshot upload:", err);
  }
}

async function closeQrScanner() {
  scannerModal.classList.add("hidden");
  if (html5QrScanner) {
    try {
      if (html5QrScanner.isScanning) await html5QrScanner.stop();
      html5QrScanner.clear();
    } catch {}
    html5QrScanner = null;
  }
}

scanQrBtn.addEventListener("click", openQrScanner);
closeScannerBtn.addEventListener("click", closeQrScanner);
scannerModal.addEventListener("click", (e) => {
  if (e.target === scannerModal) closeQrScanner();
});

qrFileInput.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file || typeof Html5Qrcode === "undefined") return;
  const tempScanner = new Html5Qrcode("qrReader");
  try {
    const decoded = await tempScanner.scanFile(file, true);
    await handleDecodedQrText(decoded);
  } catch {
    alert("Could not read a PeerDrop QR code from that image.");
  } finally {
    try { tempScanner.clear(); } catch {}
    e.target.value = "";
  }
});

// FIFO approval queue
function pumpApprovalQueue() {
  pendingQueue = pendingQueue.filter((c) => !c._closed);
  if (!pendingQueue.length) {
    approvalBanner.classList.add("hidden");
    return;
  }
  const head = pendingQueue[0];
  const label = head.metadata?.device || "Unknown Device";
  pendingQueueCount.textContent = String(pendingQueue.length);
  approvalText.textContent = `"${label}" wants to join your encrypted room.`;
  approvalBanner.classList.remove("hidden");
}

approveBtn.addEventListener("click", () => {
  const nextConn = pendingQueue.shift();
  pumpApprovalQueue();
  if (!nextConn || nextConn._closed) return;
  hostConns = hostConns.filter((x) => x.peer !== nextConn.peer && isConnAlive(x));
  hostConns.push(nextConn);
  bindConnection(nextConn);
  if (nextConn.metadata?.viaManualLink && qrShared) {
    securityText.textContent = `"${nextConn.metadata.device || "Device"}" joined via a pasted link after QR sharing.`;
    securityBanner.classList.remove("hidden");
  }
});

rejectBtn.addEventListener("click", () => {
  const nextConn = pendingQueue.shift();
  if (nextConn) {
    nextConn._closed = true;
    try { nextConn.close(); } catch {}
  }
  pumpApprovalQueue();
});

dismissSecurityBtn.addEventListener("click", () => securityBanner.classList.add("hidden"));

// Roster
function renderClientsList(roster) {
  clientsList.innerHTML = "";
  clientsCount.textContent = String(roster.length);

  roster.forEach((client) => {
    const canKick = isHost && !client.isHost && client.id !== myPeerId;
    const pill = document.createElement("div");
    pill.className = "client-pill" + (client.id === myPeerId ? " is-you" : "") + (canKick ? " kickable" : "");
    const icon = getDeviceIcon(client.device);
    const youTag = client.id === myPeerId ? '<span class="client-tag">You</span>' : "";
    const hostTag = client.isHost ? '<span class="client-tag host">Host</span>' : "";
    const kickTag = canKick ? '<span class="client-tag kick">Kick</span>' : "";
    pill.innerHTML = `<span class="client-dot"></span><span>${icon} ${escapeHtml(client.device)}</span>${youTag}${hostTag}${kickTag}`;
    if (canKick) {
      pill.title = "Click to disconnect this device";
      pill.addEventListener("click", () => kickPeer(client.id, client.device));
    }
    clientsList.appendChild(pill);
  });

  if (roster.length > 0) clientsCard.classList.remove("hidden");
}

function getHostRoster() {
  const seen = new Set([myPeerId]);
  const roster = [{ id: myPeerId, device: getDeviceLabel(), isHost: true }];
  hostConns.forEach((c) => {
    if (isConnAlive(c) && !seen.has(c.peer)) {
      seen.add(c.peer);
      roster.push({ id: c.peer, device: c.metadata?.device || "Peer Device", isHost: false });
    }
  });
  return roster;
}

async function syncConnectedPeers() {
  if (!isHost) return;
  const before = hostConns.length;
  hostConns = hostConns.filter((c) => {
    const alive = isConnAlive(c);
    if (!alive) closePeerCall(c.peer);
    return alive;
  });
  const roster = getHostRoster();
  const activeCount = roster.length - 1;
  setStatus(
    activeCount > 0 ? `${activeCount} device(s) connected` : "Waiting for scan...",
    activeCount > 0 ? "online" : "waiting"
  );
  if (activeCount > 0) disconnectBtn.classList.remove("hidden");
  else disconnectBtn.classList.add("hidden");

  renderClientsList(roster);
  if (hostConns.some(isConnReadyToSend) || before !== hostConns.length) {
    await sendEncryptedJSON({ type: "clients-update", clients: roster });
  }
}

function startLivenessLoop() {
  if (livenessTimer) clearInterval(livenessTimer);
  livenessTimer = setInterval(async () => {
    if (!isHost) return;
    if (hostConns.length > 0) {
      await syncConnectedPeers();
    }
  }, LIVENESS_INTERVAL_MS);
}

async function kickPeer(peerId, label) {
  const target = hostConns.find((c) => c.peer === peerId);
  if (!target) return;
  target._closed = true;
  closePeerCall(peerId);
  await sendEncryptedTo(target, { type: "system", text: "Disconnected by host." });
  try { target.close(); } catch {}
  hostConns = hostConns.filter((c) => c !== target);
  addSystemNotice(`Removed ${label} from room.`);
  await syncConnectedPeers();
}

// Per-peer backpressure
function waitForBuffer(c) {
  const dc = c?.dataChannel;
  if (!isConnReadyToSend(c) || !dc || dc.bufferedAmount <= BUFFER_HIGH_WATER) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    dc.bufferedAmountLowThreshold = BUFFER_LOW_WATER;
    const onLow = () => {
      dc.removeEventListener("bufferedamountlow", onLow);
      resolve();
    };
    dc.addEventListener("bufferedamountlow", onLow);
    c.once("close", onLow);
  });
}

// Theme, WakeLock, Disconnect, Reconnect
themeBtn.addEventListener("click", () => {
  const html = document.documentElement;
  const next = html.getAttribute("data-theme") === "dark" ? "light" : "dark";
  html.setAttribute("data-theme", next);
  themeBtn.textContent = next === "dark" ? "☀️" : "🌙";
});

wakeLockBtn.addEventListener("click", async () => {
  if (!("wakeLock" in navigator)) return alert("Wake Lock not supported.");
  try {
    if (wakeLock) {
      await wakeLock.release();
      wakeLock = null;
      wakeLockBtn.textContent = "⚡ Wake Off";
    } else {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLockBtn.textContent = "⚡ Wake On";
      wakeLock.addEventListener("release", () => { wakeLockBtn.textContent = "⚡ Wake Off"; });
    }
  } catch (err) {
    console.warn("Wake Lock error:", err);
  }
});

reconnectBtn.addEventListener("click", () => {
  if (!peer) return;
  reconnectAttempts = 0;
  setStatus("Reconnecting signaling...", "waiting");
  peer.reconnect();
});

disconnectBtn.addEventListener("click", () => {
  stopActiveStream();
  if (isHost) {
    hostConns.forEach((c) => { c._closed = true; try { c.close(); } catch {} });
    hostConns = [];
    setStatus("Waiting for scan...", "waiting");
    renderClientsList(getHostRoster());
  } else if (conn) {
    conn._closed = true;
    try { conn.close(); } catch {}
    conn = null;
    setStatus("Disconnected", "error");
    pairCard.classList.remove("hidden");
    clientsCard.classList.add("hidden");
  }
  disconnectBtn.classList.add("hidden");
});

// Binary frame normalization
async function normalizeBinaryFrame(rawPacket) {
  if (rawPacket instanceof ArrayBuffer) return rawPacket;
  if (ArrayBuffer.isView(rawPacket)) {
    return rawPacket.buffer.slice(rawPacket.byteOffset, rawPacket.byteOffset + rawPacket.byteLength);
  }
  if (typeof Blob !== "undefined" && rawPacket instanceof Blob) {
    return rawPacket.arrayBuffer();
  }
  throw new Error("Unsupported binary frame type");
}

// Worker-backed AES-GCM (AAD) + SHA-256
async function packEncrypted(typeByte, plainBuffer) {
  const copy = plainBuffer.slice(0);
  const res = await callWorker({ op: "encrypt", typeByte, plainBuffer: copy }, [copy]);
  return res.packet;
}

async function unpackEncrypted(rawPacket) {
  const buf = await normalizeBinaryFrame(rawPacket);
  return callWorker({ op: "decrypt", rawPacket: buf }, [buf]);
}

async function computeSha256Hex(buffer) {
  const copy = buffer.slice(0);
  const res = await callWorker({ op: "sha256", buffer: copy }, [copy]);
  return res.hex;
}

async function sendEncryptedTo(targetConn, obj) {
  if (!isConnReadyToSend(targetConn)) return false;
  const encoded = new TextEncoder().encode(JSON.stringify(obj));
  const packet = await packEncrypted(PACKET_JSON, encoded.buffer);
  targetConn.send(packet);
  return true;
}

async function sendEncryptedJSON(obj) {
  const encoded = new TextEncoder().encode(JSON.stringify(obj));
  const packet = await packEncrypted(PACKET_JSON, encoded.buffer);
  if (isHost) {
    const active = hostConns.filter(isConnReadyToSend);
    if (!active.length) return false;
    active.forEach((c) => c.send(packet));
    return true;
  }
  if (!isConnReadyToSend(conn)) {
    alert("Not connected to host yet.");
    return false;
  }
  conn.send(packet);
  return true;
}

async function sendEncryptedBinaryChunk(id, chunkBuffer, targetConns) {
  const idBytes = new TextEncoder().encode(id);
  const combined = new Uint8Array(1 + idBytes.byteLength + chunkBuffer.byteLength);
  combined[0] = idBytes.byteLength;
  combined.set(idBytes, 1);
  combined.set(new Uint8Array(chunkBuffer), 1 + idBytes.byteLength);
  const packet = await packEncrypted(PACKET_CHUNK, combined.buffer);
  targetConns.forEach((c) => {
    if (isConnReadyToSend(c)) c.send(packet);
  });
}

// Room & QR
function parseHash() {
  const params = new URLSearchParams(location.hash.slice(1));
  return { room: params.get("room"), key: params.get("key") };
}

function renderQR(url) {
  qrcodeEl.innerHTML = "";
  if (typeof QRCode === "undefined") return;
  new QRCode(qrcodeEl, { text: url, width: 156, height: 156, correctLevel: QRCode.CorrectLevel.M });
}

function wirePeerLifecycle() {
  peer.on("disconnected", () => {
    reconnectBtn.classList.remove("hidden");
    if (reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
      reconnectAttempts += 1;
      setStatus(`Signaling lost (retry ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`, "waiting");
      setTimeout(() => peer && !peer.destroyed && peer.reconnect(), 1200 * reconnectAttempts);
    } else {
      setStatus("Signaling offline", "error");
    }
  });
}

async function initSession() {
  await initServiceWorker();
  const parsed = parseHash();
  if (parsed.room && parsed.key) {
    isHost = false;
    roomId = parsed.room;
    keyBase64 = parsed.key;
    await callWorker({ op: "init", roomId, keyBase64 });
    setupJoiner();
  } else {
    isHost = true;
    roomId = "pd-" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    const raw = crypto.getRandomValues(new Uint8Array(32));
    let bin = "";
    for (let i = 0; i < raw.length; i++) bin += String.fromCharCode(raw[i]);
    keyBase64 = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    await callWorker({ op: "init", roomId, keyBase64 });

    const url = `${location.origin}${location.pathname}#room=${roomId}&key=${keyBase64}`;
    shareUrlInput.value = url;
    renderQR(url);
    setupHost();
  }
}

function setupHost() {
  if (peer) peer.destroy();
  reconnectAttempts = 0;
  setStatus("Waiting for scan...", "waiting");
  peer = new Peer(roomId, peerConfig);
  wirePeerLifecycle();

  peer.on("open", (id) => {
    myPeerId = id;
    reconnectBtn.classList.add("hidden");
    setStatus("Ready — Scan QR", "waiting");
    renderClientsList(getHostRoster());
    startLivenessLoop();
  });

  peer.on("connection", (incoming) => {
    incoming._closed = false;
    incoming.once("close", () => {
      incoming._closed = true;
      pumpApprovalQueue();
    });
    pendingQueue.push(incoming);
    pumpApprovalQueue();
  });

  peer.on("call", (call) => {
    call.answer();
    attachRemoteStream(call, "Incoming Live Stream");
  });

  peer.on("error", (err) => {
    console.error("Peer error:", err);
    setStatus(`Peer error: ${err?.type || "connection"}`, "error");
  });
}

function setupJoiner() {
  if (peer) peer.destroy();
  pairCard.classList.add("hidden");
  reconnectAttempts = 0;
  setStatus("Connecting...", "waiting");
  peer = new Peer(peerConfig);
  wirePeerLifecycle();

  peer.on("open", (id) => {
    myPeerId = id;
    reconnectBtn.classList.add("hidden");
    conn = peer.connect(roomId, {
      reliable: true,
      serialization: "binary",
      metadata: { device: getDeviceLabel(), viaManualLink: Boolean(location.hash) },
    });
    bindConnection(conn);
  });

  peer.on("call", (call) => {
    call.answer();
    attachRemoteStream(call, "Incoming Live Stream");
  });

  peer.on("error", (err) => {
    console.error("Peer error:", err);
    setStatus("Could not reach host", "error");
    pairCard.classList.remove("hidden");
  });
}

function bindConnection(c) {
  c.on("open", async () => {
    if (isHost) {
      await sendEncryptedTo(c, { type: "system", text: `Connected to ${getDeviceLabel()}` });
      await syncConnectedPeers();
      if (localStream) {
        callPeerWithStream(c.peer, localStream);
      }
    } else {
      setStatus("Connected (E2E Encrypted)", "online");
      pairCard.classList.add("hidden");
      await sendEncryptedJSON({ type: "request-roster" });
    }
    disconnectBtn.classList.remove("hidden");
    addSystemNotice(`Connected securely with ${c.metadata?.device || "peer"}.`);
  });

  c.on("data", async (rawPacket) => {
    let relayBuf = null;
    if (isHost) {
      try {
        relayBuf = await normalizeBinaryFrame(rawPacket);
        hostConns.forEach((other) => {
          if (other !== c && isConnReadyToSend(other)) other.send(relayBuf.slice(0));
        });
      } catch {}
    }
    try {
      const { typeByte, plainBuffer } = await unpackEncrypted(relayBuf || rawPacket);
      if (typeByte === PACKET_JSON) {
        const msg = JSON.parse(new TextDecoder().decode(plainBuffer));
        await handleIncomingMessage(msg);
      } else if (typeByte === PACKET_CHUNK) {
        await handleIncomingBinaryChunk(plainBuffer);
      }
    } catch (e) {
      console.error("Decrypt failed:", e);
      addSystemNotice("Decrypt failed on an incoming packet (check room link/key).");
    }
  });

  c.on("close", async () => {
    c._closed = true;
    closePeerCall(c.peer);
    if (isHost) {
      hostConns = hostConns.filter((other) => other !== c);
      await syncConnectedPeers();
    } else {
      setStatus("Disconnected", "error");
      pairCard.classList.remove("hidden");
      clientsCard.classList.add("hidden");
      disconnectBtn.classList.add("hidden");
    }
    addSystemNotice(`${c.metadata?.device || "Peer"} disconnected.`);
  });
}

copyUrlBtn.addEventListener("click", async () => {
  await navigator.clipboard.writeText(shareUrlInput.value);
  qrShared = true;
  copyUrlBtn.textContent = "Copied!";
  setTimeout(() => (copyUrlBtn.textContent = "Copy Link"), 1500);
});

newRoomBtn.addEventListener("click", () => {
  location.hash = "";
  location.reload();
});

manualJoinBtn.addEventListener("click", () => {
  const val = manualLinkInput.value.trim();
  const idx = val.indexOf("#");
  if (idx !== -1) {
    location.hash = val.slice(idx);
    location.reload();
  } else {
    alert("Invalid link. Include #room=...&key=...");
  }
});

// =========================================
// On-Demand Manifest + Live MMS/MSE Playback
// =========================================
function createLiveVideoPlayer(container, mime) {
  if (!MediaSourceCtor) return null;
  const candidateMime = mime && mime.startsWith("video/webm")
    ? 'video/webm; codecs="vp9,opus"'
    : 'video/mp4; codecs="avc1.42E01E,mp4a.40.2"';

  if (typeof MediaSourceCtor.isTypeSupported === "function" && !MediaSourceCtor.isTypeSupported(candidateMime)) {
    return null;
  }

  try {
    const ms = new MediaSourceCtor();
    const video = document.createElement("video");
    video.controls = true;
    video.playsInline = true;
    if (window.ManagedMediaSource) {
      video.disableRemotePlayback = true;
      const source = document.createElement("source");
      source.type = candidateMime;
      source.src = trackObjectUrl(URL.createObjectURL(ms));
      video.appendChild(source);
    } else {
      video.src = trackObjectUrl(URL.createObjectURL(ms));
    }

    const queue = [];
    let sb = null;
    let ended = false;
    let failed = false;

    const flush = () => {
      if (!sb || sb.updating || failed) return;
      if (queue.length > 0) {
        try {
          sb.appendBuffer(queue.shift());
        } catch (err) {
          failed = true;
          console.warn("Live appendBuffer failed, falling back to RAM Blob:", err);
        }
      } else if (ended && ms.readyState === "open") {
        try { ms.endOfStream(); } catch {}
      }
    };

    ms.addEventListener("sourceopen", () => {
      try {
        sb = ms.addSourceBuffer(candidateMime);
        sb.addEventListener("updateend", flush);
        flush();
      } catch (err) {
        failed = true;
        console.warn("SourceBuffer init failed:", err);
      }
    });

    container.innerHTML = "";
    container.appendChild(video);

    return {
      video,
      append(chunkUint8) {
        if (failed) return false;
        queue.push(chunkUint8.slice(0).buffer);
        flush();
        return !failed;
      },
      finish() {
        ended = true;
        flush();
      },
      destroy() {
        ended = true;
        queue.length = 0;
        if (video.src) releaseObjectUrl(video.src);
        const s = video.querySelector("source");
        if (s?.src) releaseObjectUrl(s.src);
        container.innerHTML = "";
      },
    };
  } catch {
    return null;
  }
}

async function publishManifest(files) {
  const activeConns = isHost ? hostConns.filter(isConnReadyToSend) : (isConnReadyToSend(conn) ? [conn] : []);
  if (!activeConns.length) {
    alert("Connect a device first before sharing a video list.");
    return;
  }
  const items = [];
  for (const file of files) {
    const id = "m-" + Math.random().toString(36).slice(2, 9);
    sharedFiles.set(id, file);
    items.push({ id, name: file.name, size: file.size, mime: file.type || "video/mp4" });
  }
  await sendEncryptedJSON({ type: "media-manifest", senderId: myPeerId, senderName: getDeviceLabel(), items });
  items.forEach((it) => addManifestCard(it, getDeviceLabel(), true));
}

manifestFileInput.addEventListener("change", (e) => {
  if (e.target.files.length) publishManifest(e.target.files);
  e.target.value = "";
});

function addManifestCard(item, senderName, isSender) {
  hideEmpty();
  const card = document.createElement("div");
  card.className = "item manifest";
  card.dataset.manifestId = item.id;
  const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  card.innerHTML = `
    <div class="item-meta">
      <span>${isSender ? "Shared (On-Demand)" : `Available from ${escapeHtml(senderName)}`} • ${formatBytes(item.size)}</span>
      <span>${time}</span>
    </div>
    <div class="item-text"><strong>🎞️ ${escapeHtml(item.name)}</strong></div>
    <div class="item-actions">
      ${isSender
        ? '<span class="small muted">Waiting for a viewer to request</span>'
        : '<button class="btn primary small watch-btn">Watch / Load</button><button class="btn ghost small ignore-btn">Dismiss</button>'}
    </div>
  `;
  if (!isSender) {
    card.querySelector(".watch-btn").addEventListener("click", async (e) => {
      e.target.disabled = true;
      e.target.textContent = "Requesting...";
      await sendEncryptedJSON({ type: "file-request", id: item.id, requesterId: myPeerId });
    });
    card.querySelector(".ignore-btn").addEventListener("click", () => card.remove());
  }
  feed.prepend(card);
}

// Transfers + SHA-256 + Cancel + RAM/Disk Override
async function handleIncomingMessage(msg) {
  if (msg.type === "system") return addSystemNotice(msg.text);
  if (msg.type === "request-roster" && isHost) return syncConnectedPeers();
  if (msg.type === "clients-update") return renderClientsList(msg.clients || []);
  if (msg.type === "text") return addTextCard(msg.text, "received");

  if (msg.type === "media-manifest") {
    (msg.items || []).forEach((it) => addManifestCard(it, msg.senderName || "Peer", false));
    return;
  }

  if (msg.type === "file-request") {
    const file = sharedFiles.get(msg.id);
    if (!file) return;
    await sendFiles([file], { transferId: msg.id, targetPeerId: msg.requesterId, liveStream: true });
    return;
  }

  if (msg.type === "file-cancel") {
    const entry = incomingFiles[msg.id];
    if (entry) {
      entry.cancelled = true;
      entry.livePlayer?.destroy?.();
      try { await entry.writer?.abort?.(); } catch {}
      entry.chunks = [];
      entry.card.classList.add("error");
      entry.card.innerHTML = `<div class="item-meta"><span>Cancelled</span><span>${escapeHtml(entry.name)}</span></div>`;
      delete incomingFiles[msg.id];
    }
    return;
  }

  if (msg.type === "file-start") {
    // Only process targeted on-demand pulls if addressed to us (or broadcast)
    if (msg.targetPeerId && msg.targetPeerId !== myPeerId) return;

    const canStreamDisk = typeof window.streamSaver !== "undefined" && !isIOS;
    const useDisk = Boolean(msg.streamToDisk) && canStreamDisk;
    const ui = addFileProgressCard(msg.id, msg.name, msg.size, "received", useDisk ? "disk" : "ram", (id) => {
      cancelIncomingFile(id);
    });

    const livePlayer = (msg.liveStream && !useDisk && (msg.mime || "").startsWith("video/"))
      ? createLiveVideoPlayer(ui.liveWrap, msg.mime)
      : null;

    const entry = {
      id: msg.id,
      mode: useDisk ? "disk" : "ram",
      name: msg.name,
      mime: msg.mime || "application/octet-stream",
      size: msg.size,
      writer: null,
      livePlayer,
      chunks: [],
      received: 0,
      cancelled: false,
      card: ui.card,
      fill: ui.fill,
      switchBtn: ui.switchBtn,
    };
    incomingFiles[msg.id] = entry;

    if (useDisk) {
      try {
        const stream = window.streamSaver.createWriteStream(msg.name, { size: msg.size });
        entry.writer = stream.getWriter();
      } catch {
        entry.mode = "ram";
      }
    }

    if (ui.switchBtn) {
      ui.switchBtn.addEventListener("click", async () => {
        if (entry.mode === "disk" && entry.writer) {
          try { await entry.writer.abort(); } catch {}
          entry.writer = null;
          entry.mode = "ram";
          ui.switchBtn.textContent = "Switched to RAM";
          ui.switchBtn.disabled = true;
        }
      });
    }
    return;
  }

  if (msg.type === "file-end") {
    const entry = incomingFiles[msg.id];
    if (!entry || entry.cancelled) return;
    delete incomingFiles[msg.id];

    if (entry.livePlayer) entry.livePlayer.finish();

    if (entry.received !== msg.size) {
      entry.card.classList.add("error");
      entry.card.innerHTML = `<div class="item-meta"><span>Size mismatch</span><span>${formatBytes(entry.received)} / ${formatBytes(msg.size)}</span></div><div class="item-text"><strong>${escapeHtml(entry.name)}</strong></div>`;
      return;
    }

    if (entry.mode === "disk" && entry.writer) {
      try {
        await entry.writer.close();
        finalizeDiskFileCard(entry.card, entry.name, entry.size, "received", msg.sha256);
      } catch (err) {
        entry.card.classList.add("error");
        entry.card.innerHTML = `<div class="item-meta"><span>Disk write error</span><span>${escapeHtml(err.message || "close failed")}</span></div><div class="item-text"><strong>${escapeHtml(entry.name)}</strong></div>`;
      }
      return;
    }

    const blob = new Blob(entry.chunks, { type: entry.mime });
    entry.chunks = [];
    let verified = null;
    if (msg.sha256) {
      const actual = await computeSha256Hex(await blob.arrayBuffer());
      verified = actual === msg.sha256;
    }
    finalizeFileCard(entry.card, entry.name, entry.mime, entry.size, blob, "received", verified, entry.livePlayer);
  }
}

async function cancelIncomingFile(id) {
  const entry = incomingFiles[id];
  if (!entry) return;
  entry.cancelled = true;
  entry.livePlayer?.destroy?.();
  try { await entry.writer?.abort?.(); } catch {}
  entry.chunks = [];
  delete incomingFiles[id];
  await sendEncryptedJSON({ type: "file-cancel", id });
  entry.card.classList.add("error");
  entry.card.innerHTML = `<div class="item-meta"><span>Cancelled</span><span>${escapeHtml(entry.name)}</span></div>`;
}

async function handleIncomingBinaryChunk(plainBuffer) {
  const bytes = new Uint8Array(plainBuffer);
  const idLen = bytes[0];
  const id = new TextDecoder().decode(bytes.subarray(1, 1 + idLen));
  const chunkBytes = bytes.subarray(1 + idLen);

  const entry = incomingFiles[id];
  if (!entry || entry.cancelled) return;

  entry.received += chunkBytes.byteLength;
  if (entry.mode === "disk" && entry.writer) {
    await entry.writer.write(chunkBytes);
  } else {
    entry.chunks.push(new Uint8Array(chunkBytes));
    if (entry.livePlayer) {
      entry.livePlayer.append(chunkBytes);
    }
  }
  entry.fill.style.width = Math.min(100, Math.round((entry.received / entry.size) * 100)) + "%";
}

async function sendTextMessage() {
  const text = textInput.value.trim();
  if (!text) return;
  const ok = await sendEncryptedJSON({ type: "text", text });
  if (ok) {
    addTextCard(text, "sent");
    textInput.value = "";
  }
}

sendTextBtn.addEventListener("click", sendTextMessage);
textInput.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
    e.preventDefault();
    sendTextMessage();
  }
});

pasteSendBtn.addEventListener("click", async () => {
  try {
    const text = (await navigator.clipboard.readText()).trim();
    if (!text) return alert("Clipboard is empty.");
    const ok = await sendEncryptedJSON({ type: "text", text });
    if (ok) addTextCard(text, "sent");
  } catch {
    alert("Clipboard read blocked. Paste and tap Send.");
  }
});

async function sendFiles(files, opts = {}) {
  for (const file of files) {
    let activeConns = isHost ? hostConns.filter(isConnReadyToSend) : (isConnReadyToSend(conn) ? [conn] : []);
    if (isHost && opts.targetPeerId) {
      activeConns = activeConns.filter((c) => c.peer === opts.targetPeerId);
    }
    if (!activeConns.length) {
      alert("Connect a device first before sending files.");
      return;
    }

    const streamToDisk = !opts.liveStream && directDiskToggle.checked && file.size > LARGE_FILE_THRESHOLD && !isIOS;
    const id = opts.transferId || ("f-" + Math.random().toString(36).slice(2, 9));
    const state = { cancelled: false };
    activeTransfers.set(id, state);

    const ui = addFileProgressCard(id, file.name, file.size, "sent", streamToDisk ? "disk" : "ram", async (tid) => {
      const st = activeTransfers.get(tid);
      if (st) st.cancelled = true;
      await sendEncryptedJSON({ type: "file-cancel", id: tid });
      ui.card.classList.add("error");
      ui.card.innerHTML = `<div class="item-meta"><span>Cancelled</span><span>${escapeHtml(file.name)}</span></div>`;
    });

    await sendEncryptedJSON({
      type: "file-start",
      id,
      name: file.name,
      mime: file.type,
      size: file.size,
      streamToDisk,
      liveStream: Boolean(opts.liveStream),
      targetPeerId: opts.targetPeerId || null,
    });

    let offset = 0;
    let nextChunkPromise = offset < file.size ? file.slice(0, CHUNK_SIZE).arrayBuffer() : null;

    while (offset < file.size && !state.cancelled) {
      let targets = isHost ? hostConns.filter(isConnReadyToSend) : (isConnReadyToSend(conn) ? [conn] : []);
      if (isHost && opts.targetPeerId) targets = targets.filter((c) => c.peer === opts.targetPeerId);
      if (!targets.length) break;
      await Promise.all(targets.map((c) => waitForBuffer(c)));

      const chunkBuf = await nextChunkPromise;
      offset += chunkBuf.byteLength;
      nextChunkPromise = offset < file.size
        ? file.slice(offset, offset + CHUNK_SIZE).arrayBuffer()
        : null;

      await sendEncryptedBinaryChunk(id, chunkBuf, targets);
      ui.fill.style.width = Math.min(100, Math.round((offset / file.size) * 100)) + "%";
    }

    activeTransfers.delete(id);
    if (state.cancelled) continue;

    let sha256 = null;
    if (file.size <= 250 * 1024 * 1024) {
      sha256 = await computeSha256Hex(await file.arrayBuffer());
    }

    await sendEncryptedJSON({ type: "file-end", id, size: file.size, sha256 });
    if (streamToDisk) {
      finalizeDiskFileCard(ui.card, file.name, file.size, "sent", sha256);
    } else {
      finalizeFileCard(ui.card, file.name, file.type, file.size, file, "sent", null, null);
    }
  }
}

fileInput.addEventListener("change", (e) => {
  if (e.target.files.length) sendFiles(e.target.files);
  e.target.value = "";
});

["dragenter", "dragover"].forEach((evt) => {
  dropZone.addEventListener(evt, (e) => { e.preventDefault(); dropZone.classList.add("dragover"); });
});
["dragleave", "drop"].forEach((evt) => {
  dropZone.addEventListener(evt, (e) => { e.preventDefault(); dropZone.classList.remove("dragover"); });
});
dropZone.addEventListener("drop", (e) => {
  if (e.dataTransfer.files.length) sendFiles(e.dataTransfer.files);
});

// Multi-Peer Streaming Fan-Out + VP9 Preference + Bitrate Cap
function getActivePeerIds() {
  if (isHost) {
    return hostConns.filter(isConnReadyToSend).map((c) => c.peer);
  }
  return isConnReadyToSend(conn) ? [conn.peer] : [];
}

function preferCodec(pc, mimeType = "video/VP9") {
  try {
    if (!pc || typeof RTCRtpSender === "undefined" || !RTCRtpSender.getCapabilities) return;
    const caps = RTCRtpSender.getCapabilities("video");
    if (!caps || !caps.codecs) return;
    const preferred = caps.codecs.filter((c) => c.mimeType.toLowerCase() === mimeType.toLowerCase());
    const fallbacks = caps.codecs.filter((c) => c.mimeType.toLowerCase() !== mimeType.toLowerCase());
    if (!preferred.length) return;
    pc.getTransceivers().forEach((t) => {
      if (t.sender?.track?.kind === "video" && typeof t.setCodecPreferences === "function") {
        t.setCodecPreferences([...preferred, ...fallbacks]);
      }
    });
  } catch (err) {
    console.warn("VP9 codec preference skipped:", err);
  }
}

function applyVideoSenderTuning(pc, maxBitrate = SCREEN_MAX_BITRATE) {
  try {
    const sender = pc?.getSenders?.().find((s) => s.track?.kind === "video");
    if (!sender) return;
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = maxBitrate;
    params.degradationPreference = "maintain-resolution";
    sender.setParameters(params).catch(() => {});
  } catch {}
}

function callPeerWithStream(peerId, stream) {
  if (!peer || !peerId || !stream) return;
  closePeerCall(peerId);
  const call = peer.call(peerId, stream);
  if (!call) return;
  peerCalls.set(peerId, call);

  const pc = call.peerConnection;
  if (pc) {
    preferCodec(pc, "video/VP9");
    pc.addEventListener("connectionstatechange", () => {
      if (pc.connectionState === "connected") {
        applyVideoSenderTuning(pc, SCREEN_MAX_BITRATE);
      }
    });
    setTimeout(() => applyVideoSenderTuning(pc, SCREEN_MAX_BITRATE), 300);
  }

  call.on("close", () => {
    if (peerCalls.get(peerId) === call) peerCalls.delete(peerId);
  });
}

function broadcastStreamToAllPeers(stream) {
  const targets = getActivePeerIds();
  targets.forEach((pid) => callPeerWithStream(pid, stream));
}

function closePeerCall(peerId) {
  const existing = peerCalls.get(peerId);
  if (existing) {
    try { existing.close(); } catch {}
    peerCalls.delete(peerId);
  }
}

streamFileInput.addEventListener("change", (e) => {
  const file = e.target.files[0];
  const targets = getActivePeerIds();
  if (!file || !targets.length) return;
  const canCapture = typeof localVideo.captureStream === "function" || typeof localVideo.mozCaptureStream === "function";
  if (isIOS || !canCapture) {
    addSystemNotice("iOS Safari doesn't support live file streaming—sending file instead.");
    sendFiles([file]);
    e.target.value = "";
    return;
  }
  stopActiveStream();
  const url = trackObjectUrl(URL.createObjectURL(file));
  localVideo.src = url;
  localVideo.classList.remove("hidden");
  remoteVideo.classList.add("hidden");
  streamTitle.textContent = `Streaming (VP9): ${file.name}`;
  streamSection.classList.remove("hidden");
  localVideo.onloadedmetadata = () => {
    localVideo.play().then(() => {
      const stream = localVideo.captureStream ? localVideo.captureStream() : localVideo.mozCaptureStream();
      localStream = stream;
      broadcastStreamToAllPeers(stream);
    }).catch(() => {});
  };
  e.target.value = "";
});

shareScreenBtn.addEventListener("click", async () => {
  const targets = getActivePeerIds();
  if (!targets.length) return alert("Connect a device first.");
  if (!navigator.mediaDevices?.getDisplayMedia) return alert("Screen sharing not supported.");
  try {
    stopActiveStream();
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { ideal: 1280, max: 1920 }, height: { ideal: 720, max: 1080 }, frameRate: { ideal: 15, max: 30 } },
      audio: true,
    });
    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack && "contentHint" in videoTrack) {
      videoTrack.contentHint = "detail";
    }
    localStream = stream;
    localVideo.srcObject = stream;
    localVideo.classList.remove("hidden");
    remoteVideo.classList.add("hidden");
    streamTitle.textContent = `Sharing Screen (VP9 • ${targets.length} peer${targets.length > 1 ? "s" : ""})`;
    streamSection.classList.remove("hidden");
    broadcastStreamToAllPeers(stream);
    videoTrack.addEventListener("ended", stopActiveStream);
  } catch {}
});

function attachRemoteStream(call, title) {
  currentCall = call;
  call.on("stream", (stream) => {
    remoteVideo.srcObject = stream;
    remoteVideo.classList.remove("hidden");
    localVideo.classList.add("hidden");
    streamTitle.textContent = title;
    streamSection.classList.remove("hidden");
    remoteVideo.play().catch(() => {});
  });
  call.on("close", stopActiveStream);
}

function stopActiveStream() {
  if (currentCall) { currentCall.close(); currentCall = null; }
  peerCalls.forEach((call) => { try { call.close(); } catch {} });
  peerCalls.clear();
  if (localStream) { localStream.getTracks().forEach((t) => t.stop()); localStream = null; }
  if (localVideo.src) releaseObjectUrl(localVideo.src);
  remoteVideo.srcObject = null;
  localVideo.srcObject = null;
  localVideo.src = "";
  streamSection.classList.add("hidden");
}
closeStreamBtn.addEventListener("click", stopActiveStream);

// Feed UI + RAM Release
function hideEmpty() { emptyState.classList.add("hidden"); }

function addSystemNotice(text) {
  hideEmpty();
  const div = document.createElement("div");
  div.className = "small muted";
  div.style.textAlign = "center";
  div.textContent = `• ${text}`;
  feed.prepend(div);
}

function addTextCard(text, direction) {
  hideEmpty();
  const item = document.createElement("div");
  item.className = `item ${direction}`;
  const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  item.innerHTML = `
    <div class="item-meta"><span>${direction === "sent" ? "You" : "Peer"}</span><span>${time}</span></div>
    <div class="item-text">${linkify(text)}</div>
    <div class="item-actions"><button class="btn secondary small copy-btn">Copy</button></div>
  `;
  item.querySelector(".copy-btn").addEventListener("click", async (e) => {
    await navigator.clipboard.writeText(text);
    e.target.textContent = "Copied!";
    setTimeout(() => (e.target.textContent = "Copy"), 1200);
  });
  feed.prepend(item);
}

function addFileProgressCard(id, name, size, direction, mode, onCancel) {
  hideEmpty();
  const item = document.createElement("div");
  item.className = `item ${direction}`;
  const canSwitch = direction === "received" && mode === "disk";
  item.innerHTML = `
    <div class="item-meta">
      <span>${direction === "sent" ? "Sending" : "Receiving"} • ${mode.toUpperCase()}</span>
      <span>${formatBytes(size)}</span>
    </div>
    <div class="item-text"><strong>${escapeHtml(name)}</strong></div>
    <div class="live-wrap"></div>
    <div class="progress-bar"><div class="progress-fill"></div></div>
    <div class="item-actions">
      ${canSwitch ? '<button class="btn ghost small switch-ram-btn">Use RAM Instead</button>' : ""}
      <button class="btn danger small cancel-btn">Cancel</button>
    </div>
  `;
  item.querySelector(".cancel-btn").addEventListener("click", () => onCancel(id));
  feed.prepend(item);
  return {
    card: item,
    fill: item.querySelector(".progress-fill"),
    switchBtn: item.querySelector(".switch-ram-btn"),
    liveWrap: item.querySelector(".live-wrap"),
  };
}

function finalizeFileCard(card, name, mime, size, blob, direction, verified, livePlayer) {
  if (livePlayer) {
    // Keep live video playing seamlessly, just add Download & Release RAM buttons
    const url = trackObjectUrl(URL.createObjectURL(blob));
    const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const badge = verified === true ? " • SHA-256 OK" : verified === false ? " • SHA-256 MISMATCH" : "";
    const meta = card.querySelector(".item-meta");
    if (meta) meta.innerHTML = `<span>${direction === "sent" ? "Sent" : "Received"} • ${formatBytes(size)} (RAM Live)${badge}</span><span>${time}</span>`;
    const actions = card.querySelector(".item-actions");
    if (actions) {
      actions.innerHTML = `<a class="btn primary small" href="${url}" download="${escapeHtml(name)}">Download</a><button class="btn ghost small unload-btn">Release RAM</button>`;
      actions.querySelector(".unload-btn").addEventListener("click", () => {
        livePlayer.destroy();
        releaseObjectUrl(url);
        actions.querySelector(".unload-btn")?.remove();
      });
    }
    return;
  }

  const url = trackObjectUrl(URL.createObjectURL(blob));
  const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const badge = verified === true ? " • SHA-256 OK" : verified === false ? " • SHA-256 MISMATCH" : "";

  let preview = "";
  if (mime.startsWith("video/")) preview = `<video src="${url}" controls playsinline></video>`;
  else if (mime.startsWith("image/")) preview = `<img src="${url}" alt="${escapeHtml(name)}" />`;
  else if (mime.startsWith("audio/")) preview = `<audio src="${url}" controls></audio>`;

  card.innerHTML = `
    <div class="item-meta">
      <span>${direction === "sent" ? "Sent" : "Received"} • ${formatBytes(size)} (RAM)${badge}</span>
      <span>${time}</span>
    </div>
    <div class="item-text"><strong>${escapeHtml(name)}</strong></div>
    <div class="preview-wrap">${preview}</div>
    <div class="item-actions">
      <a class="btn primary small" href="${url}" download="${escapeHtml(name)}">Download</a>
      ${preview ? '<button class="btn ghost small unload-btn">Release RAM</button>' : ""}
    </div>
  `;
  const unloadBtn = card.querySelector(".unload-btn");
  if (unloadBtn) {
    unloadBtn.addEventListener("click", () => {
      const wrap = card.querySelector(".preview-wrap");
      if (wrap) wrap.innerHTML = "";
      releaseObjectUrl(url);
      unloadBtn.remove();
    });
  }
}

function finalizeDiskFileCard(card, name, size, direction, sha256) {
  const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  card.innerHTML = `
    <div class="item-meta">
      <span>${direction === "sent" ? "Sent" : "Received"} • ${formatBytes(size)} (Disk)</span>
      <span>${time}</span>
    </div>
    <div class="item-text"><strong>${escapeHtml(name)}</strong></div>
    <div class="small muted">${sha256 ? `SHA-256: ${sha256.slice(0, 16)}…` : "Streamed directly to/from disk."}</div>
  `;
}

clearFeedBtn.addEventListener("click", () => {
  releaseAllObjectUrls();
  sharedFiles.clear();
  feed.innerHTML = "";
  feed.appendChild(emptyState);
  emptyState.classList.remove("hidden");
});

initSession();
