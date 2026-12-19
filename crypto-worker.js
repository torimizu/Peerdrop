// PeerDrop v5.4 Web Worker — Off-thread AES-256-GCM (with Room AAD) & SHA-256
let cryptoKey = null;
let aadBytes = new Uint8Array(0);

function base64UrlToBytes(b64) {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const std = (b64 + pad).replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(std);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

self.onmessage = async (event) => {
  const msg = event.data;
  const { reqId, op } = msg;

  try {
    if (op === "init") {
      const raw = base64UrlToBytes(msg.keyBase64);
      cryptoKey = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
      aadBytes = new TextEncoder().encode(msg.roomId || "");
      self.postMessage({ reqId, ok: true });
      return;
    }

    if (op === "encrypt") {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const cipher = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: aadBytes },
        cryptoKey,
        msg.plainBuffer
      );
      const packet = new Uint8Array(1 + 12 + cipher.byteLength);
      packet[0] = msg.typeByte;
      packet.set(iv, 1);
      packet.set(new Uint8Array(cipher), 13);
      self.postMessage({ reqId, ok: true, packet: packet.buffer }, [packet.buffer]);
      return;
    }

    if (op === "decrypt") {
      const bytes = new Uint8Array(msg.rawPacket);
      const typeByte = bytes[0];
      const iv = bytes.subarray(1, 13);
      const cipher = bytes.subarray(13);
      const plainBuffer = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: aadBytes },
        cryptoKey,
        cipher
      );
      self.postMessage({ reqId, ok: true, typeByte, plainBuffer }, [plainBuffer]);
      return;
    }

    if (op === "sha256") {
      const digest = await crypto.subtle.digest("SHA-256", msg.buffer);
      const hex = Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      self.postMessage({ reqId, ok: true, hex });
    }
  } catch (err) {
    self.postMessage({ reqId, ok: false, error: err?.message || String(err) });
  }
};
