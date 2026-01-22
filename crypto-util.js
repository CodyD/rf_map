// crypto-util.js
// Fixed-length encryption/decryption for a single secret using:
// PBKDF2(passcode, salt, iter, SHA-256) -> AES-GCM key
// plaintext is PKCS#7 padded to padBytes so ciphertext length is constant.

function b64encode(bytes) {
  let s = "";
  bytes = new Uint8Array(bytes);
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function b64decode(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function pkcs7Pad(data, blockSize) {
  // Here "blockSize" is our fixed padBytes target, not AES block size.
  if (data.length > blockSize) {
    throw new Error(`Secret too long (${data.length} bytes). Increase padBytes.`);
  }
  const padLen = blockSize - data.length;
  const out = new Uint8Array(blockSize);
  out.set(data, 0);
  out.fill(padLen, data.length); // PKCS#7-like padding
  return out;
}

function pkcs7Unpad(padded) {
  if (!padded.length) throw new Error("Bad padding (empty).");
  const padLen = padded[padded.length - 1];
  if (padLen < 1 || padLen > padded.length) throw new Error("Bad padding.");
  // Validate last padLen bytes all equal padLen
  for (let i = padded.length - padLen; i < padded.length; i++) {
    if (padded[i] !== padLen) throw new Error("Bad padding.");
  }
  return padded.slice(0, padded.length - padLen);
}

async function deriveAesKeyFromPasscode(passcode, saltBytes, iterations = 200000) {
  const enc = new TextEncoder();
  const passBytes = enc.encode(passcode);

  const baseKey = await crypto.subtle.importKey(
    "raw",
    passBytes,
    "PBKDF2",
    false,
    ["deriveKey"]
  );

  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: saltBytes,
      iterations,
      hash: "SHA-256",
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

async function encryptFixedSecret({ secret, passcode, padBytes = 128, iterations = 200000 }) {
  const enc = new TextEncoder();
  const secretBytes = enc.encode(secret);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12)); // recommended for GCM

  const key = await deriveAesKeyFromPasscode(passcode, salt, iterations);
  const padded = pkcs7Pad(secretBytes, padBytes);

  const ctBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, padded);
  const ct = new Uint8Array(ctBuf);

  return {
    version: 1,
    kdf: { name: "PBKDF2", hash: "SHA-256", iter: iterations },
    cipher: { name: "AES-GCM" },
    padBytes,
    salt_b64: b64encode(salt),
    iv_b64: b64encode(iv),
    ct_b64: b64encode(ct),
  };
}

async function decryptFixedSecret({ blob, passcode }) {
  if (!blob || blob.version !== 1) throw new Error("Unsupported blob version.");
  const salt = b64decode(blob.salt_b64);
  const iv = b64decode(blob.iv_b64);
  const ct = b64decode(blob.ct_b64);

  const key = await deriveAesKeyFromPasscode(passcode, salt, blob.kdf?.iter ?? 200000);

  let ptBuf;
  try {
    ptBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
  } catch {
    // Wrong passcode or tampered blob
    throw new Error("Decryption failed (wrong passcode or corrupted blob).");
  }

  const padded = new Uint8Array(ptBuf);
  // Ensure fixed-length expectation
  if (blob.padBytes && padded.length !== blob.padBytes) {
    throw new Error("Decrypted length mismatch (bad blob/padBytes).");
  }

  const unpadded = pkcs7Unpad(padded);
  return new TextDecoder().decode(unpadded);
}
