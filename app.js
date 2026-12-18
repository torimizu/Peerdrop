// =========================================
// PeerDrop — Secure Multi-Device WebRTC Drop & Sync App
// Hybrid Mode: RAM Preview (<100 MB) + Direct-to-Disk (>100 MB)
// =========================================

const CHUNK_SIZE = 64 * 1024;             // 64 KB chunks
const LARGE_FILE_THRESHOLD = 100 * 1024 * 1024; // 100 MB threshold for auto disk streaming

let peer = null;
let conn = null;            // Used by joiners (Android / iPhone / iPad)
let hostConns = [];         // Used by host (PC) to hold ALL connected devices
let currentCall = null;
let localStream = null;
let cryptoKey = null;
let roomId = null;
let keyBase64 = null;
let isHost = true;
let wakeLock = null;
let pendingConn = null;

// WebRTC ICE Server Config (STUN + optional TURN for strict 4G/5G networks)
const peerConfig = {
  debug: 1,
  config: {
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      // Uncomment and add your free TURN credentials here (e.g., Metered.ca or ExpressTURN)
      // for reliable Mobile Data <-> Mobile Data connections:
      // {
      //   urls: "turn:a.relay.metered.ca:80",
      //   username: "YOUR_USERNAME",
      //   credential: "YOUR_PASSWORD",
      // },
      // {
      //   urls: "turn:a.relay.metered.ca:443?transport=tcp",
      //   username: "YOUR_USERNAME",
      //   credential: "YOUR_PASSWORD",
      // },
    ],
  },
};

// Incoming file buffers / disk writers
const incomingFiles = {};

// DOM References
const statusDot = document.getElementById("statusDot");
const statusText = document.getElementById("statusText");
const disconnectBtn = document.getElementById("disconnectBtn");
const shareUrlInput = document.getElementById("shareUrlInput");
const copyUrlBtn = document.getElementById("copyUrlBtn");
const newRoomBtn = document.getElementById("newRoomBtn");
const manualLinkInput = document.getElementById("manualLinkInput");
const manualJoinBtn = document.getElementById("manualJoinBtn");
const qrcodeEl = document.getElementById("qrcode");
const pairCard = document.getElementById("pairCard");

const approvalBanner = document.getElementById("approvalBanner");
const approvalText = document.getElementById("approvalText");
const approveBtn = document.getElementById("approveBtn");
const rejectBtn = document.getElementById("rejectBtn");

const textInput = document.getElementById("textInput");
const sendTextBtn = document.getElementById("sendTextBtn");
const pasteSendBtn = document.getElementById("pasteSendBtn");
const fileInput = document.getElementById("fileInput");
const streamFileInput = document.getElementById("streamFileInput");
const shareScreenBtn = document.getElementById("shareScreenBtn");
const directDiskToggle = document.getElementById("directDiskToggle");
const dropZone = document.getElementById("dropZone");

const streamSection = document.getElementById("streamSection");
const streamTitle = document.getElementById("streamTitle");
const remoteVideo = document.getElementById("remoteVideo");
const localVideo = document.getElementById("localVideo");
const closeStreamBtn = document.getElementById("closeStreamBtn");

const feed = document.getElementById("feed");
const emptyState = document.getElementById("emptyState");
const clearFeedBtn = document.getElementById("clearFeedBtn");
const themeBtn = document.getElementById("themeBtn");
const wakeLockBtn = document.getElementById("wakeLockBtn");

// =========================================
// Helpers: Status, Theme, Wake Lock
// =========================================
function setStatus(text, state = "waiting") {
  statusText.textContent = text;
  statusDot.className = "dot";
  if (state === "online") statusDot.classList.add("online");
  if (state === "error") statusDot.classList.add("error");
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

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(2) + " MB";
  return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";
}

function hasActiveConnection() {
  if (isHost) return hostConns.some((c) => c.open);
  return Boolean(conn && conn.open);
}

function getPrimaryPeerId() {
  if (isHost) {
    const active = hostConns.find((c) => c.open);
    return active ? active.peer : null;
  }
  return conn && conn.open ? conn.peer : null;
}

async function waitForBuffer(dc, maxBuffered = 1024 * 1024) {
  while (dc && dc.open && dc.dataChannel && dc.dataChannel.bufferedAmount > maxBuffered) {
    await new Promise((r) => setTimeout(r, 20));
  }
}

themeBtn.addEventListener("click", () => {
  const html = document.documentElement;
  const next = html.getAttribute("data-theme") === "dark" ? "light" : "dark";
  html.setAttribute("data-theme", next);
  themeBtn.textContent = next === "dark" ? "☀️" : "🌙";
});

wakeLockBtn.addEventListener("click", async () => {
  if (!("wakeLock" in navigator)) {
    alert("Screen Wake Lock is not supported on this browser.");
    return;
  }
  try {
    if (wakeLock) {
      await wakeLock.release();
      wakeLock = null;
      wakeLockBtn.textContent = "⚡ Wake Off";
    } else {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLockBtn.textContent = "⚡ Wake On";
      wakeLock.addEventListener("release", () => {
        wakeLockBtn.textContent = "⚡ Wake Off";
      });
    }
  } catch (err) {
    console.warn("Wake Lock error:", err);
  }
});

disconnectBtn.addEventListener("click", () => {
  stopActiveStream();
  if (isHost) {
    hostConns.forEach((c) => c.close());
    hostConns = [];
    setStatus("Waiting for scan...", "waiting");
  } else if (conn) {
    conn.close();
    conn = null;
    setStatus("Disconnected", "error");
    pairCard.classList.remove("hidden");
  }
  disconnectBtn.classList.add("hidden");
});

// =========================================
// End-to-End AES-256-GCM Encryption Helpers
// =========================================
function bytesToBase64(bytes) {
  let binary = "";
  const arr = new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) binary += String.fromCharCode(arr[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64ToBytes(b64) {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const std = (b64 + pad).replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(std);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function generateKey() {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  return { key, b64: bytesToBase64(raw) };
}

async function importKey(b64) {
  const raw = base64ToBytes(b64);
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function encryptBytes(buffer) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, cryptoKey, buffer);
  return { iv: bytesToBase64(iv), data: bytesToBase64(cipher) };
}

async function decryptBytes(payload) {
  const iv = base64ToBytes(payload.iv);
  const data = base64ToBytes(payload.data);
  return crypto.subtle.decrypt({ name: "AES-GCM", iv }, cryptoKey, data);
}

async function sendEncryptedTo(targetConn, obj) {
  if (!targetConn || !targetConn.open) return false;
  const encoded = new TextEncoder().encode(JSON.stringify(obj));
  const encrypted = await encryptBytes(encoded);
  targetConn.send(encrypted);
  return true;
}

async function sendEncrypted(obj) {
  const encoded = new TextEncoder().encode(JSON.stringify(obj));
  const encrypted = await encryptBytes(encoded);

  if (isHost) {
    const active = hostConns.filter((c) => c.open);
    if (!active.length) {
      alert("No devices connected yet. Scan the QR code first.");
      return false;
    }
    active.forEach((c) => c.send(encrypted));
    return true;
  } else {
    if (!conn || !conn.open) {
      alert("Not connected to host yet.");
      return false;
    }
    conn.send(encrypted);
    return true;
  }
}

// =========================================
// Room Setup & QR Code
// =========================================
function parseHash() {
  const hash = location.hash.slice(1);
  const params = new URLSearchParams(hash);
  return { room: params.get("room"), key: params.get("key") };
}

function renderQR(url) {
  qrcodeEl.innerHTML = "";
  new QRCode(qrcodeEl, {
    text: url,
    width: 156,
    height: 156,
    correctLevel: QRCode.CorrectLevel.M,
  });
}

async function initSession() {
  const parsed = parseHash();
  if (parsed.room && parsed.key) {
    // Joiner Mode
    isHost = false;
    roomId = parsed.room;
    keyBase64 = parsed.key;
    cryptoKey = await importKey(keyBase64);
    setupJoiner();
  } else {
    // Host Mode
    isHost = true;
    roomId = "pd-" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    const generated = await generateKey();
    cryptoKey = generated.key;
    keyBase64 = generated.b64;

    const url = `${location.origin}${location.pathname}#room=${roomId}&key=${keyBase64}`;
    shareUrlInput.value = url;
    renderQR(url);
    setupHost();
  }
}

function setupHost() {
  if (peer) peer.destroy();
  setStatus("Waiting for scan...", "waiting");
  peer = new Peer(roomId, peerConfig);

  peer.on("open", () => {
    setStatus("Ready — Scan QR", "waiting");
  });

  peer.on("connection", (incoming) => {
    pendingConn = incoming;
    const label = incoming.metadata?.device || "Unknown Device";
    approvalText.textContent = `"${label}" wants to join your encrypted room.`;
    approvalBanner.classList.remove("hidden");
  });

  peer.on("call", (call) => {
    call.answer();
    attachRemoteStream(call, "Incoming Live Stream");
  });

  peer.on("error", (err) => {
    console.error("Peer error:", err);
    setStatus("Connection error", "error");
  });
}

approveBtn.addEventListener("click", () => {
  if (!pendingConn) return;
  approvalBanner.classList.add("hidden");
  const newConn = pendingConn;
  pendingConn = null;
  hostConns.push(newConn);
  bindConnection(newConn);
  sendEncryptedTo(newConn, { type: "system", text: `Connected to ${getDeviceLabel()}` });
});

rejectBtn.addEventListener("click", () => {
  if (pendingConn) pendingConn.close();
  pendingConn = null;
  approvalBanner.classList.add("hidden");
});

function setupJoiner() {
  if (peer) peer.destroy();
  pairCard.classList.add("hidden");
  setStatus("Connecting...", "waiting");
  peer = new Peer(peerConfig);

  peer.on("open", () => {
    conn = peer.connect(roomId, {
      reliable: true,
      metadata: { device: getDeviceLabel() },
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
  c.on("open", () => {
    if (isHost) {
      const count = hostConns.filter((x) => x.open).length;
      setStatus(`${count} device(s) connected`, "online");
    } else {
      setStatus("Connected (E2E Encrypted)", "online");
      pairCard.classList.add("hidden");
    }
    disconnectBtn.classList.remove("hidden");
    addSystemNotice(`Connected securely with ${c.metadata?.device || "peer"}.`);
  });

  c.on("data", async (encryptedPayload) => {
    // If we are the host (PC), relay to all OTHER connected devices (e.g., Android -> iPhone)
    if (isHost) {
      hostConns.forEach((other) => {
        if (other !== c && other.open) {
          other.send(encryptedPayload);
        }
      });
    }

    try {
      const decryptedBuf = await decryptBytes(encryptedPayload);
      const msg = JSON.parse(new TextDecoder().decode(decryptedBuf));
      await handleIncomingMessage(msg);
    } catch (e) {
      console.error("Decryption failed:", e);
    }
  });

  c.on("close", () => {
    if (isHost) {
      hostConns = hostConns.filter((other) => other !== c);
      const count = hostConns.filter((x) => x.open).length;
      setStatus(
        count ? `${count} device(s) connected` : "Waiting for scan...",
        count ? "online" : "waiting"
      );
      if (!count) disconnectBtn.classList.add("hidden");
    } else {
      setStatus("Disconnected", "error");
      pairCard.classList.remove("hidden");
      disconnectBtn.classList.add("hidden");
    }
    addSystemNotice(`${c.metadata?.device || "Peer"} disconnected.`);
  });
}

// URL & Manual Join Controls
copyUrlBtn.addEventListener("click", async () => {
  await navigator.clipboard.writeText(shareUrlInput.value);
  copyUrlBtn.textContent = "Copied!";
  setTimeout(() => (copyUrlBtn.textContent = "Copy Link"), 1500);
});

newRoomBtn.addEventListener("click", () => {
  location.hash = "";
  location.reload();
});

manualJoinBtn.addEventListener("click", () => {
  const val = manualLinkInput.value.trim();
  if (!val) return;
  const idx = val.indexOf("#");
  if (idx !== -1) {
    location.hash = val.slice(idx);
    location.reload();
  } else {
    alert("Invalid link. Make sure it includes #room=...&key=...");
  }
});

// =========================================
// Messaging, Clipboard & Hybrid File Transfer (RAM vs Direct-to-Disk)
// =========================================
async function handleIncomingMessage(msg) {
  if (msg.type === "system") {
    addSystemNotice(msg.text);
  } else if (msg.type === "text") {
    addTextCard(msg.text, "received");
  } else if (msg.type === "file-start") {
    const useDisk = Boolean(msg.streamToDisk) && typeof window.streamSaver !== "undefined";
    const progressEl = addFileProgressCard(
      msg.id,
      msg.name,
      msg.size,
      "received",
      useDisk ? "disk" : "ram"
    );

    if (useDisk) {
      try {
        const fileStream = window.streamSaver.createWriteStream(msg.name, { size: msg.size });
        const writer = fileStream.getWriter();
        incomingFiles[msg.id] = {
          mode: "disk",
          name: msg.name,
          mime: msg.mime || "application/octet-stream",
          size: msg.size,
          writer,
          received: 0,
          card: progressEl.card,
          fill: progressEl.fill,
        };
      } catch (err) {
        console.warn("StreamSaver failed, falling back to RAM:", err);
        incomingFiles[msg.id] = {
          mode: "ram",
          name: msg.name,
          mime: msg.mime || "application/octet-stream",
          size: msg.size,
          chunks: [],
          received: 0,
          card: progressEl.card,
          fill: progressEl.fill,
        };
      }
    } else {
      incomingFiles[msg.id] = {
        mode: "ram",
        name: msg.name,
        mime: msg.mime || "application/octet-stream",
        size: msg.size,
        chunks: [],
        received: 0,
        card: progressEl.card,
        fill: progressEl.fill,
      };
    }
  } else if (msg.type === "file-chunk") {
    const entry = incomingFiles[msg.id];
    if (!entry) return;
    const chunkBytes = base64ToBytes(msg.data);
    entry.received += chunkBytes.byteLength;

    if (entry.mode === "disk" && entry.writer) {
      await entry.writer.write(chunkBytes);
    } else {
      entry.chunks.push(chunkBytes);
    }

    const pct = Math.min(100, Math.round((entry.received / entry.size) * 100));
    entry.fill.style.width = pct + "%";
  } else if (msg.type === "file-end") {
    const entry = incomingFiles[msg.id];
    if (!entry) return;

    if (entry.mode === "disk" && entry.writer) {
      await entry.writer.close();
      finalizeDiskFileCard(entry.card, entry.name, entry.size, "received");
    } else {
      const blob = new Blob(entry.chunks, { type: entry.mime });
      finalizeFileCard(entry.card, entry.name, entry.mime, entry.size, blob, "received");
    }
    delete incomingFiles[msg.id];
  }
}

sendTextBtn.addEventListener("click", async () => {
  const text = textInput.value.trim();
  if (!text) return;
  const ok = await sendEncrypted({ type: "text", text });
  if (ok) {
    addTextCard(text, "sent");
    textInput.value = "";
  }
});

pasteSendBtn.addEventListener("click", async () => {
  try {
    const text = (await navigator.clipboard.readText()).trim();
    if (!text) return alert("Clipboard is empty.");
    const ok = await sendEncrypted({ type: "text", text });
    if (ok) addTextCard(text, "sent");
  } catch {
    alert("Clipboard read blocked by browser. Paste into the box and tap Send.");
  }
});

async function sendFiles(files) {
  for (const file of files) {
    if (!hasActiveConnection()) {
      alert("Connect a device first before sending files.");
      return;
    }

    const streamToDisk =
      directDiskToggle.checked && file.size > LARGE_FILE_THRESHOLD;
    const id = "f-" + Math.random().toString(36).slice(2, 9);
    const { card, fill } = addFileProgressCard(
      id,
      file.name,
      file.size,
      "sent",
      streamToDisk ? "disk" : "ram"
    );

    await sendEncrypted({
      type: "file-start",
      id,
      name: file.name,
      mime: file.type,
      size: file.size,
      streamToDisk,
    });

    // Always read one 64 KB slice at a time from disk (zero full-file RAM buffering on sender)
    let offset = 0;
    while (offset < file.size) {
      const activeConns = isHost ? hostConns.filter((c) => c.open) : [conn];
      for (const c of activeConns) {
        await waitForBuffer(c);
      }

      const slice = file.slice(offset, offset + CHUNK_SIZE);
      const chunkBuf = await slice.arrayBuffer();

      await sendEncrypted({
        type: "file-chunk",
        id,
        data: bytesToBase64(chunkBuf),
      });

      offset += chunkBuf.byteLength;
      const pct = Math.min(100, Math.round((offset / file.size) * 100));
      fill.style.width = pct + "%";
    }

    await sendEncrypted({ type: "file-end", id });

    if (streamToDisk) {
      finalizeDiskFileCard(card, file.name, file.size, "sent");
    } else {
      finalizeFileCard(card, file.name, file.type, file.size, file, "sent");
    }
  }
}

fileInput.addEventListener("change", (e) => {
  if (e.target.files.length) sendFiles(e.target.files);
  e.target.value = "";
});

// Drag & Drop
["dragenter", "dragover"].forEach((evt) => {
  dropZone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropZone.classList.add("dragover");
  });
});
["dragleave", "drop"].forEach((evt) => {
  dropZone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropZone.classList.remove("dragover");
  });
});
dropZone.addEventListener("drop", (e) => {
  if (e.dataTransfer.files.length) sendFiles(e.dataTransfer.files);
});

// =========================================
// Live Video File Streaming (with iOS Fallback) & Screen Sharing
// =========================================
streamFileInput.addEventListener("change", (e) => {
  const file = e.target.files[0];
  const targetPeerId = getPrimaryPeerId();
  if (!file || !targetPeerId) return;

  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
  const canCapture =
    typeof localVideo.captureStream === "function" ||
    typeof localVideo.mozCaptureStream === "function";

  // iOS Safari frequently blocks or sends empty tracks with video.captureStream()
  if (isIOS || !canCapture) {
    addSystemNotice("iOS Safari doesn't support live file streaming—sending file instead.");
    sendFiles([file]);
    e.target.value = "";
    return;
  }

  stopActiveStream();
  const url = URL.createObjectURL(file);
  localVideo.src = url;
  localVideo.classList.remove("hidden");
  remoteVideo.classList.add("hidden");
  streamTitle.textContent = `Streaming: ${file.name}`;
  streamSection.classList.remove("hidden");

  localVideo.onloadedmetadata = () => {
    localVideo.play().then(() => {
      const stream = localVideo.captureStream
        ? localVideo.captureStream()
        : localVideo.mozCaptureStream();

      if (!stream || stream.getVideoTracks().length === 0) {
        addSystemNotice("Live stream unavailable for this format—sending file instead.");
        stopActiveStream();
        sendFiles([file]);
        return;
      }

      localStream = stream;
      currentCall = peer.call(targetPeerId, stream);
    }).catch(() => {
      alert("Tap play on the local video preview to start streaming.");
    });
  };

  e.target.value = "";
});

shareScreenBtn.addEventListener("click", async () => {
  const targetPeerId = getPrimaryPeerId();
  if (!targetPeerId) return alert("Connect a device first.");
  if (!navigator.mediaDevices?.getDisplayMedia) {
    return alert("Screen sharing is not supported on this mobile browser.");
  }
  try {
    stopActiveStream();
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    localStream = stream;
    localVideo.srcObject = stream;
    localVideo.classList.remove("hidden");
    remoteVideo.classList.add("hidden");
    streamTitle.textContent = "Sharing Your Screen";
    streamSection.classList.remove("hidden");
    currentCall = peer.call(targetPeerId, stream);
    stream.getVideoTracks()[0].addEventListener("ended", stopActiveStream);
  } catch (err) {
    console.warn("Screen share canceled:", err);
  }
});

function attachRemoteStream(call, title) {
  currentCall = call;
  call.on("stream", (stream) => {
    remoteVideo.srcObject = stream;
    remoteVideo.classList.remove("hidden");
    localVideo.classList.add("hidden");
    streamTitle.textContent = title;
    streamSection.classList.remove("hidden");
    remoteVideo.play().catch((err) => {
      console.warn("Autoplay blocked, user can tap play:", err);
    });
  });
  call.on("close", stopActiveStream);
}

function stopActiveStream() {
  if (currentCall) {
    currentCall.close();
    currentCall = null;
  }
  if (localStream) {
    localStream.getTracks().forEach((t) => t.stop());
    localStream = null;
  }
  remoteVideo.srcObject = null;
  localVideo.srcObject = null;
  localVideo.src = "";
  streamSection.classList.add("hidden");
}

closeStreamBtn.addEventListener("click", stopActiveStream);

// =========================================
// Feed UI Rendering
// =========================================
function hideEmpty() {
  emptyState.classList.add("hidden");
}

function escapeHtml(str) {
  return str.replace(/[&<>"']/g, (m) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[m]));
}

function linkify(text) {
  const escaped = escapeHtml(text);
  return escaped.replace(/(https?:\/\/[^\s]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
}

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
    <div class="item-meta">
      <span>${direction === "sent" ? "You" : "Peer"}</span>
      <span>${time}</span>
    </div>
    <div class="item-text">${linkify(text)}</div>
    <div class="item-actions">
      <button class="btn secondary small copy-btn">Copy</button>
    </div>
  `;
  item.querySelector(".copy-btn").addEventListener("click", async (e) => {
    await navigator.clipboard.writeText(text);
    e.target.textContent = "Copied!";
    setTimeout(() => (e.target.textContent = "Copy"), 1200);
  });
  feed.prepend(item);
}

function addFileProgressCard(id, name, size, direction, mode = "ram") {
  hideEmpty();
  const item = document.createElement("div");
  item.className = `item ${direction}`;
  const modeLabel = mode === "disk" ? " • Disk Stream" : " • In RAM";
  item.innerHTML = `
    <div class="item-meta">
      <span>${direction === "sent" ? "Sending" : "Receiving"} file${modeLabel}</span>
      <span>${formatBytes(size)}</span>
    </div>
    <div class="item-text"><strong>${escapeHtml(name)}</strong></div>
    <div class="progress-bar"><div class="progress-fill"></div></div>
  `;
  feed.prepend(item);
  return { card: item, fill: item.querySelector(".progress-fill") };
}

function finalizeFileCard(card, name, mime, size, blob, direction) {
  const url = URL.createObjectURL(blob);
  const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  let preview = "";
  if (mime.startsWith("video/")) {
    preview = `<video src="${url}" controls playsinline></video>`;
  } else if (mime.startsWith("image/")) {
    preview = `<img src="${url}" alt="${escapeHtml(name)}" />`;
  } else if (mime.startsWith("audio/")) {
    preview = `<audio src="${url}" controls></audio>`;
  }

  card.innerHTML = `
    <div class="item-meta">
      <span>${direction === "sent" ? "Sent" : "Received"} • ${formatBytes(size)} (In RAM)</span>
      <span>${time}</span>
    </div>
    <div class="item-text"><strong>${escapeHtml(name)}</strong></div>
    ${preview}
    <div class="item-actions">
      <a class="btn primary small" href="${url}" download="${escapeHtml(name)}">Download</a>
    </div>
  `;
}

function finalizeDiskFileCard(card, name, size, direction) {
  const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const note = direction === "sent"
    ? "Streamed directly from disk (zero full-file RAM used)."
    : "Saved directly to your device's Downloads folder (zero full-file RAM used).";
  card.innerHTML = `
    <div class="item-meta">
      <span>${direction === "sent" ? "Sent" : "Received"} • ${formatBytes(size)} (Disk Stream)</span>
      <span>${time}</span>
    </div>
    <div class="item-text"><strong>${escapeHtml(name)}</strong></div>
    <div class="small muted">${note}</div>
  `;
}

clearFeedBtn.addEventListener("click", () => {
  feed.innerHTML = "";
  feed.appendChild(emptyState);
  emptyState.classList.remove("hidden");
});

// Boot
initSession();
