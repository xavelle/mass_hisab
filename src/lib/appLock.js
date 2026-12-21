// ============================================================
// অ্যাপ লক — এই ডিভাইসের জন্য আলাদা PIN/পাসওয়ার্ড (অ্যাকাউন্ট
// পাসওয়ার্ড নয়)। শুধু এই ফোন/ব্রাউজারেই থাকে (localStorage),
// সার্ভারে কিছু যায় না, হিসাবের ডেটায় হাত পড়ে না।
// PIN সল্টসহ SHA-256 হ্যাশ করে রাখা হয়, আসল PIN রাখা হয় না।
// ফিঙ্গারপ্রিন্ট: WebAuthn platform authenticator (ব্রাউজারে চললে);
// Capacitor WebView-তে অনেক ফোনে WebAuthn চলে না — তখন PIN-ই ভরসা,
// UI-তে সৎভাবে জানানো হয়।
// ============================================================

const keyFor = (session) =>
  `mh_lock_${session?.mess?.id || 'x'}_${session?.user?.id || 'x'}`;

export function getLock(session) {
  try {
    const raw = localStorage.getItem(keyFor(session));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveLock(session, lock) {
  localStorage.setItem(keyFor(session), JSON.stringify(lock));
}

export function clearLock(session) {
  localStorage.removeItem(keyFor(session));
}

async function sha256Hex(text) {
  const bytes = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function randomHex(len) {
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  return [...arr].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// নতুন PIN সেট/বদল — আগের ফিঙ্গারপ্রিন্ট credential থাকলে রেখে দেয়
export async function setPin(session, pin) {
  const prev = getLock(session) || {};
  const salt = randomHex(16);
  const hash = await sha256Hex(`${salt}:${pin}`);
  saveLock(session, { ...prev, salt, hash });
}

export async function verifyPin(session, pin) {
  const lock = getLock(session);
  if (!lock || !lock.hash) return false;
  return (await sha256Hex(`${lock.salt}:${pin}`)) === lock.hash;
}

/* ---------- প্যাটার্ন লক (3x3 ডট) ----------
   প্যাটার্ন = ডট নম্বরের ক্রম (যেমন "0-1-2-5-8"), PIN-এর মতোই
   সল্টসহ SHA-256 হ্যাশ করে রাখা হয়, আসল প্যাটার্ন রাখা হয় না। */

export async function setPattern(session, seq) {
  const prev = getLock(session) || {};
  const patternSalt = randomHex(16);
  const patternHash = await sha256Hex(`${patternSalt}:pattern:${seq}`);
  saveLock(session, { ...prev, patternSalt, patternHash });
}

export async function verifyPattern(session, seq) {
  const lock = getLock(session);
  if (!lock || !lock.patternHash) return false;
  return (await sha256Hex(`${lock.patternSalt}:pattern:${seq}`)) === lock.patternHash;
}

export function hasPattern(session) {
  return !!getLock(session)?.patternHash;
}

export function removePattern(session) {
  const lock = getLock(session);
  if (!lock) return;
  const { patternSalt, patternHash, ...rest } = lock;
  saveLock(session, rest);
}

/* ---------- ফিঙ্গারপ্রিন্ট (WebAuthn) ---------- */

const b64url = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const fromB64url = (s) => {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};

/* নেটিভ অ্যাপে (Capacitor) আসল ফিঙ্গারপ্রিন্ট প্লাগইন — WebView-তে
   WebAuthn অনেক ফোনে চলে না, নেটিভ প্লাগইন সরাসরি ফোনের
   ফিঙ্গারপ্রিন্ট সেন্সর ব্যবহার করে। ওয়েবসাইটে প্লাগইন নেই,
   তখন আগের WebAuthn পথই চলবে। */
async function nativeBiometric() {
  try {
    const { Capacitor } = await import('@capacitor/core');
    if (!Capacitor.isNativePlatform()) return null;
    const { NativeBiometric } = await import(
      '@capgo/capacitor-native-biometric'
    );
    return NativeBiometric;
  } catch {
    return null;
  }
}

async function nativeVerify() {
  const nb = await nativeBiometric();
  if (!nb) throw new Error('no-native-biometric');
  const avail = await nb.isAvailable({ useFallback: false });
  if (!avail.isAvailable) throw new Error('biometric-unavailable');
  await nb.verifyIdentity({
    reason: 'MassBook আনলক করতে ফিঙ্গারপ্রিন্ট দাও',
    title: 'MassBook লক',
    subtitle: 'ফিঙ্গারপ্রিন্ট দিয়ে আনলক করো',
    negativeButtonText: 'পাসওয়ার্ড দেব',
  });
  return true;
}

export async function fingerprintAvailable() {
  try {
    const nb = await nativeBiometric();
    if (nb) {
      const avail = await nb.isAvailable({ useFallback: false });
      if (avail.isAvailable) return true;
    }
  } catch { /* ওয়েব পথে যাও */ }
  try {
    if (!window.PublicKeyCredential || !navigator.credentials) return false;
    if (!PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable)
      return false;
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

// ফিঙ্গারপ্রিন্ট চালু করা — নেটিভ অ্যাপে আসল সেন্সর যাচাই করে
// nativeFinger ফ্ল্যাগ সেভ হয়; ওয়েবে WebAuthn credential id সেভ হয়
export async function enrollFingerprint(session) {
  const nb = await nativeBiometric();
  if (nb) {
    await nativeVerify();
    const lock = getLock(session) || {};
    saveLock(session, { ...lock, nativeFinger: true });
    return;
  }
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const userId = new TextEncoder().encode(
    `${session.mess.id}:${session.user.id}`,
  );
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge,
      rp: { name: 'MassBook', id: location.hostname },
      user: {
        id: userId,
        name: session.user.username || session.user.display_name || 'user',
        displayName: session.user.display_name || 'MassBook user',
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required',
        residentKey: 'preferred',
      },
      timeout: 60000,
      attestation: 'none',
    },
  });
  if (!cred) throw new Error('no-credential');
  const lock = getLock(session) || {};
  saveLock(session, { ...lock, credId: b64url(cred.rawId) });
}

export function removeFingerprint(session) {
  const lock = getLock(session);
  if (!lock) return;
  const { credId, nativeFinger, ...rest } = lock;
  saveLock(session, rest);
}

export function hasFingerprint(session) {
  const lock = getLock(session);
  return !!(lock && (lock.credId || lock.nativeFinger));
}

// ফিঙ্গারপ্রিন্ট দিয়ে আনলক — ডিভাইস যাচাই সফল হলেই true
// (লোকাল লক, তাই সার্ভার-যাচাই নেই; PIN সবসময় বিকল্প হিসেবে থাকে)
export async function unlockWithFingerprint(session) {
  const lock = getLock(session);
  if (lock && lock.nativeFinger) return nativeVerify();
  // নেটিভ অ্যাপে পুরনো WebAuthn সেটআপ থাকলেও আসল সেন্সরেই চেষ্টা করো
  const nb = await nativeBiometric();
  if (nb) return nativeVerify();
  if (!lock || !lock.credId) throw new Error('no-credential');
  const assertion = await navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rpId: location.hostname,
      allowCredentials: [
        { type: 'public-key', id: fromB64url(lock.credId) },
      ],
      userVerification: 'required',
      timeout: 60000,
    },
  });
  if (!assertion) throw new Error('no-assertion');
  return true;
}
