// ============================================================
// মেস হিসাব — Firebase/Firestore data layer
// পুরনো Supabase RPC (supabase-legacy/schema.sql) এর সব লজিক
// এখানে client-side এ replicate করা হয়েছে।
//
// Firestore data model:
//   messes/{messId}                       { name, joinCode, createdAt }
//   joinCodes/{JOINCODE}                  { messId }            (login lookup)
//   messes/{messId}/users/{userId}        { username, passwordHash (SHA-256 hex),
//                                           displayName, role, recoveryCodeHash?, createdAt }
//   messes/{messId}/months/{YYYY-M}       { year, month, label, status, closedAt, createdAt }
//   messes/{messId}/expenses/{id}         { monthId, submittedBy, submittedByName,
//                                           amount, category, note, status,
//                                           reviewedBy?, reviewNote?, tok?, createdAt }
//   messes/{messId}/advances/{id}         { monthId, memberId, amount, collectedBy,
//                                           note, tok?, createdAt }
//   sessions/{token}                      { messId, userId, createdAt, expiresAt }
//
// SECURITY NOTE (সৎ স্বীকারোক্তি):
// - পাসওয়ার্ড SHA-256 দিয়ে hash করে রাখা হয় (Web Crypto, client-side)।
//   Firestore-only client app-এ hash গুলো পড়া যায় by design — পুরনো
//   Supabase সেটআপেও anon key দিয়ে RPC গুলো একইভাবে open ছিল। বন্ধু-বান্ধব/
//   পরিবারের মেস app-এর জন্য এটা গ্রহণযোগ্য; banking-grade নয়।
// - আসল per-user authorization-এর জন্য Firebase Auth দরকার হতো, যা এই
//   app-এ নেই (custom join-code auth)। firestore.rules-এ best-effort
//   structural + session-token check আছে — সীমাবদ্ধতা rules ফাইলে লেখা।
// ============================================================

import {
  collection,
  doc,
  getDoc,
  getDocs,
  getDocsFromServer,
  onSnapshot,
  setDoc,
  addDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  orderBy,
  limit,
  runTransaction,
  writeBatch,
  arrayUnion,
  Timestamp,
} from 'firebase/firestore';
import { getDb, isConfigured } from './firebase.js';

export { isConfigured };

const SESSION_DAYS = 30;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // বিভ্রান্তিকর অক্ষর বাদ
const HEX_CHARS = '0123456789ABCDEF';

const BN_MONTHS = [
  'জানুয়ারি', 'ফেব্রুয়ারি', 'মার্চ', 'এপ্রিল', 'মে', 'জুন',
  'জুলাই', 'আগস্ট', 'সেপ্টেম্বর', 'অক্টোবর', 'নভেম্বর', 'ডিসেম্বর',
];
const EN_MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const BN_DIGITS = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'];

// ---------- small helpers ----------

async function sha256Hex(text) {
  const bytes = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function randFrom(charset, len) {
  const arr = new Uint32Array(len);
  crypto.getRandomValues(arr);
  return [...arr].map((n) => charset[n % charset.length]).join('');
}

const newId = () =>
  typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : randFrom(HEX_CHARS, 32);

function bnMonthLabel(year, month) {
  const yBn = String(year)
    .split('')
    .map((d) => BN_DIGITS[Number(d)] ?? d)
    .join('');
  return `${BN_MONTHS[month - 1]} ${yBn}`;
}

// ---------- flexible periods ----------
// পিরিয়ড ক্যালেন্ডার মাসে বাঁধা নয় — অ্যাডমিন যেদিন ক্লোজ করে সেদিন শেষ,
// নতুন পিরিয়ড সেদিন থেকেই শুরু। পুরনো calendar-month ডকুমেন্টের সাথে
// backward compatible (year/month থেকে start ধরা হয়)।

export function periodStartMs(m) {
  const s = m.startDate;
  if (s && s.toMillis) return s.toMillis();
  if (typeof s === 'string') {
    const t = Date.parse(s);
    if (!isNaN(t)) return t;
  }
  if (m.year && m.month) return new Date(m.year, m.month - 1, 1).getTime();
  const c = m.createdAt;
  if (c && c.toMillis) return c.toMillis();
  if (typeof c === 'string') {
    const t = Date.parse(c);
    if (!isNaN(t)) return t;
  }
  return 0;
}

function periodEndMs(m) {
  const e = m.endDate;
  if (e && e.toMillis) return e.toMillis();
  if (typeof e === 'string') {
    const t = Date.parse(e);
    if (!isNaN(t)) return t;
  }
  const c = m.closedAt;
  if (c && c.toMillis) return c.toMillis();
  if (typeof c === 'string') {
    const t = Date.parse(c);
    if (!isNaN(t)) return t;
  }
  return null;
}

const bnD = (n) =>
  String(n)
    .split('')
    .map((d) => BN_DIGITS[Number(d)] ?? d)
    .join('');

function dayMonth(ms, lang) {
  const d = new Date(ms);
  const day = d.getDate();
  if (lang === 'en') return `${day} ${EN_MONTHS[d.getMonth()]}`;
  return `${bnD(day)} ${BN_MONTHS[d.getMonth()]}`;
}

// "১–১৩ অক্টোবর ২০২৬" / "1–13 October 2026"
export function periodRangeLabel(startMs, endMs, lang) {
  const s = new Date(startMs);
  const e = new Date(endMs);
  const en = lang === 'en';
  const dd = (n) => (en ? String(n) : bnD(n));
  const mm = (i) => (en ? EN_MONTHS[i] : BN_MONTHS[i]);
  const yy = (y) => (en ? String(y) : bnD(y));
  // একই দিনে শুরু-শেষ হলে একটাই তারিখ দেখাও ("১–১ অক্টোবর" নয়)
  if (
    s.getFullYear() === e.getFullYear() &&
    s.getMonth() === e.getMonth() &&
    s.getDate() === e.getDate()
  )
    return `${dd(s.getDate())} ${mm(s.getMonth())} ${yy(s.getFullYear())}`;
  if (s.getFullYear() === e.getFullYear() && s.getMonth() === e.getMonth())
    return `${dd(s.getDate())}–${dd(e.getDate())} ${mm(s.getMonth())} ${yy(s.getFullYear())}`;
  if (s.getFullYear() === e.getFullYear())
    return `${dd(s.getDate())} ${mm(s.getMonth())} – ${dd(e.getDate())} ${mm(e.getMonth())} ${yy(s.getFullYear())}`;
  return `${dd(s.getDate())} ${mm(s.getMonth())} ${yy(s.getFullYear())} – ${dd(e.getDate())} ${mm(e.getMonth())} ${yy(e.getFullYear())}`;
}

// পিরিয়ডের display লেবেল (lang-aware) — raw month ডকুমেন্ট নেয়
export function periodDisplay(m, lang) {
  // অ্যাডমিন কাস্টম শিরোনাম দিলে অটো লেখার বদলে সেটাই দেখাবে
  if (m.customTitle && String(m.customTitle).trim()) return String(m.customTitle).trim();
  const en = lang === 'en';
  const startMs = periodStartMs(m);
  if (m.status === 'closed') {
    const endMs = periodEndMs(m) || startMs;
    const r = periodRangeLabel(startMs, endMs, lang);
    return m.note ? `${m.note} (${r})` : r;
  }
  const s = dayMonth(startMs, lang);
  if (m.note) return en ? `${m.note} (${s} – ongoing)` : `${m.note} (${s} থেকে চলমান)`;
  return en ? `Ongoing since ${s}` : `${s} থেকে চলমান`;
}

const iso = (ts) => (ts && ts.toDate ? ts.toDate().toISOString() : null);
const num = (v) => Number(v || 0);
// YYYY-MM-DD — খরচ/পেমেন্টের তারিখ (ইউজার দেয়, backdate allowed)
function todayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function validDateStr(s) {
  if (typeof s !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

// ---------- session ----------

// localStorage-এর mh_token দিয়ে session + user + mess resolve করে।
// মেয়াদোত্তীর্ণ/ভুল token হলে Error — App.jsx এটা ধরে logout করে।
async function sessionCtx() {
  const db = getDb();
  const token = localStorage.getItem('mh_token');
  if (!token) throw new Error('সেশন শেষ — আবার লগইন করো');

  const sSnap = await getDoc(doc(db, 'sessions', token));
  if (!sSnap.exists()) throw new Error('সেশন শেষ — আবার লগইন করো');
  const s = sSnap.data();
  if (!s.expiresAt || s.expiresAt.toMillis() < Date.now()) {
    await deleteDoc(doc(db, 'sessions', token)).catch(() => {});
    throw new Error('সেশন শেষ — আবার লগইন করো');
  }

  const uSnap = await getDoc(doc(db, 'messes', s.messId, 'users', s.userId));
  if (!uSnap.exists()) throw new Error('সেশন শেষ — আবার লগইন করো');
  const mSnap = await getDoc(doc(db, 'messes', s.messId));
  if (!mSnap.exists()) throw new Error('সেশন শেষ — আবার লগইন করো');

  const u = uSnap.data();
  const m = mSnap.data();
  if (u.active === false) throw new Error('এই অ্যাকাউন্ট নিষ্ক্রিয় করা হয়েছে');
  // পাসওয়ার্ড রিসেটের পর পুরনো সেশন বাতিল: user-এর sessionValidAfter-এর
  // আগের তৈরি সেশন reject হয় (sessions collection query ছাড়াই —
  // rules-এ sessions list নিষেধ)।
  if (
    u.sessionValidAfter &&
    s.createdAt.toMillis() < u.sessionValidAfter.toMillis()
  ) {
    await deleteDoc(doc(db, 'sessions', token)).catch(() => {});
    throw new Error('সেশন শেষ — আবার লগইন করো');
  }
  return {
    db,
    token,
    me: { id: uSnap.id, ...u },
    mess: { id: mSnap.id, ...m },
  };
}

function requireAdmin(me) {
  if (me.role !== 'admin') throw new Error('FORBIDDEN');
}

function usersCol(db, messId) {
  return collection(db, 'messes', messId, 'users');
}
function monthsCol(db, messId) {
  return collection(db, 'messes', messId, 'months');
}
function expensesCol(db, messId) {
  return collection(db, 'messes', messId, 'expenses');
}
function advancesCol(db, messId) {
  return collection(db, 'messes', messId, 'advances');
}
function paymentsCol(db, messId) {
  return collection(db, 'messes', messId, 'payments');
}

// ---------- activity log (হিস্ট্রি + নোটিফিকেশন) ----------
// নতুন collection-এর rules নেই বলে লগ চলমান পিরিয়ডের ডকুমেন্টে
// activity array-তে থাকে (months update tokenOk দিয়ে অনুমোদিত)।
// লগ ব্যর্থ হলেও মূল কাজ কখনো আটকাবে না।
async function logActivity(db, token, me, mess, entry, monthId) {
  try {
    let mid = monthId;
    if (!mid) {
      const snap = await getDocs(query(monthsCol(db, mess.id), where('status', '==', 'open')));
      if (snap.empty) return;
      mid = snap.docs[0].id;
    }
    await updateDoc(doc(db, 'messes', mess.id, 'months', mid), {
      activity: arrayUnion({
        id: newId(), at: Date.now(), byId: me.id, by: me.displayName || '?', ...entry,
      }),
      tok: token,
    });
  } catch { /* লগ না হলেও মূল কাজ হয়ে গেছে */ }
}

// আইটেম ধরে বাজার: [{name, qty, unit, price}] যাচাই করে পরিষ্কার করে
export const ITEM_UNITS = ['কেজি', 'গ্রাম', 'টা', 'লিটার', 'প্যাকেট', 'বোতল', 'হালি', 'ডজন'];
function cleanItems(items) {
  if (!Array.isArray(items) || !items.length) return null;
  const out = items.slice(0, 50).map((it) => ({
    name: String(it?.name || '').trim().slice(0, 60),
    qty: Number(it?.qty) || 0,
    unit: ITEM_UNITS.includes(it?.unit) ? it.unit : 'টা',
    price: Number(it?.price) || 0,
  })).filter((it) => it.name && it.price > 0);
  return out.length ? out : null;
}
const itemsTotal = (items) => items.reduce((x, it) => x + it.price, 0);

// হিস্ট্রি বিস্তারিত: আগের মান → পরের মান দেখানোর জন্য রেকর্ডের ছবি (snapshot)।
// শুধু লগে যোগ হয়, মূল হিসাব/ডেটা বদলায় না।
const expSnap = (e) => ({
  amount: num(e.amount), category: e.category || null, note: e.note || null,
  source: e.source === 'fund' ? 'fund' : 'own',
  expenseDate: e.expenseDate || null,
  items: Array.isArray(e.items) && e.items.length ? e.items : null,
  status: e.status || null, submittedByName: e.submittedByName || null,
});
const advSnap = (a, memberName) => ({
  amount: num(a.amount), note: a.note || null, memberName: memberName || null,
});
const paySnap = (a, memberName) => ({
  amount: num(a.amount), kind: a.kind || null, note: a.note || null,
  paymentDate: a.paymentDate || null, memberName: memberName || null,
});

// চলতি পিরিয়ডের ফান্ড ব্যালেন্স = মোট অ্যাডভান্স − ফান্ড থেকে approved খরচ
async function currentFundBalance(db, messId, monthId) {
  const [aSnap, eSnap] = await Promise.all([
    getDocs(query(advancesCol(db, messId), where('monthId', '==', monthId))),
    getDocs(query(expensesCol(db, messId), where('monthId', '==', monthId), where('status', '==', 'approved'), where('source', '==', 'fund'))),
  ]);
  const totalAdv = aSnap.docs.reduce((s, d) => s + num(d.data().amount), 0);
  const fundSpent = eSnap.docs.reduce((s, d) => s + num(d.data().amount), 0);
  return totalAdv - fundSpent;
}

// খোলা পিরিয়ড — না থাকলে এখন থেকে শুরু করে বানায়।
async function ensureOpenPeriod(db, messId, tok) {
  const snap = await getDocs(
    query(monthsCol(db, messId), where('status', '==', 'open')),
  );
  if (!snap.empty) {
    const docs = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    docs.sort((a, b) => periodStartMs(b) - periodStartMs(a));
    return docs[0];
  }
  const now = Timestamp.now();
  const data = {
    startDate: now,
    endDate: null,
    note: null,
    status: 'open',
    closedAt: null,
    createdAt: now,
    ...(tok ? { tok } : {}),
  };
  const ref = await addDoc(monthsCol(db, messId), data);
  return { id: ref.id, ...data };
}

// পুরনো নামে wrapper (ভেতরে period ব্যবহার করে)
async function ensureOpenMonth(db, messId, tok) {
  return ensureOpenPeriod(db, messId, tok);
}

// খালি join code দাবি করা — transaction দিয়ে atomic claim।
async function claimJoinCode(db, messId) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = randFrom(CODE_CHARS, 6);
    const ref = doc(db, 'joinCodes', code);
    try {
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(ref);
        if (snap.exists()) throw new Error('TAKEN');
        tx.set(ref, { messId });
      });
      return code;
    } catch (e) {
      if (e.message !== 'TAKEN') throw e;
    }
  }
  throw new Error('মেস কোড বানানো যাচ্ছে না, আবার চেষ্টা করো');
}

// ---------- ফোন / ইউজারনেম লুকআপ (মেস কোড খোঁজা) ----------

// বাংলা ডিজিট → ইংরেজি, +880 → 0 ফরম্যাটে ফোন normalize।
export function normPhone(s) {
  let d = String(s || '')
    .replace(/[০-৯]/g, (c) => String(BN_DIGITS.indexOf(c)))
    .replace(/\D/g, '');
  if (d.startsWith('880')) d = '0' + d.slice(3);
  return d;
}

export function validPhone(s) {
  if (!s || !String(s).trim()) return true; // ফোন ঐচ্ছিক
  const d = normPhone(s);
  return d.length >= 10 && d.length <= 13;
}

function isPhoneLike(s) {
  const raw = String(s || '').trim();
  if (!raw || !/^\+?[\d\s-]+$/.test(raw)) return false;
  const d = normPhone(raw);
  return d.length >= 10 && d.length <= 13;
}

const normUserKey = (s) => String(s || '').trim().toLowerCase();

// loginLookup/{key} doc: { entries: [{messId, userId}] } — key হলো
// 'ph_<ফোন>' বা 'un_<ইউজারনেম-lowercase>'। একই ফোন/ইউজারনেম একাধিক
// মেসে থাকতে পারে, তাই entries array।
async function upsertLookup(db, key, entry) {
  const ref = doc(db, 'loginLookup', key);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    let entries = snap.exists() ? snap.data().entries || [] : [];
    entries = entries.filter(
      (e) => !(e.messId === entry.messId && e.userId === entry.userId),
    );
    entries.push(entry);
    tx.set(ref, { entries: entries.slice(-20) });
  });
}

async function removeLookup(db, key, messId, userId) {
  const ref = doc(db, 'loginLookup', key);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) return;
    const entries = (snap.data().entries || []).filter(
      (e) => !(e.messId === messId && e.userId === userId),
    );
    tx.set(ref, { entries });
  });
}

// ইউজারের ইউজারনেম + ফোন দুটোর জন্যই lookup entry হালনাগাদ রাখে।
// ব্যর্থ হলে মূল কাজ (signup/login) আটকায় না — তাই catch ভেতরে।
async function syncLoginLookup(db, { messId, userId, username, phone }) {
  const entry = { messId, userId };
  try {
    if (username) await upsertLookup(db, 'un_' + normUserKey(username), entry);
    const ph = normPhone(phone);
    if (ph.length >= 10) await upsertLookup(db, 'ph_' + ph, entry);
  } catch {
    // lookup ব্যর্থ = শুধু খোঁজার সুবিধা কাজ করবে না, অ্যাকাউন্ট ঠিক থাকবে
  }
}

// ইউজারনেম বা ফোন নাম্বার দিয়ে মেস খোঁজা (লগইনের আগে, পাসওয়ার্ড ছাড়া
// শুধু মেসের নাম + কোড + ইউজারনেম দেখায় — ভেতরে ঢুকতে পাসওয়ার্ড লাগবেই)।
export async function findMyMesses(idValue) {
  const db = getDb();
  const keys = [];
  if (isPhoneLike(idValue)) keys.push('ph_' + normPhone(idValue));
  keys.push('un_' + normUserKey(idValue));
  const seen = new Set();
  const out = [];
  for (const k of keys) {
    const snap = await getDoc(doc(db, 'loginLookup', k));
    if (!snap.exists()) continue;
    for (const e of snap.data().entries || []) {
      const uid = e.messId + ':' + e.userId;
      if (seen.has(uid)) continue;
      seen.add(uid);
      const mSnap = await getDoc(doc(db, 'messes', e.messId));
      if (!mSnap.exists()) continue;
      const uSnap = await getDoc(doc(db, 'messes', e.messId, 'users', e.userId));
      out.push({
        mess_name: await messDisplayName(db, e.messId, mSnap.data().name),
        join_code: mSnap.data().joinCode,
        username: uSnap.exists() ? uSnap.data().username : '',
        display_name: uSnap.exists() ? uSnap.data().displayName : '',
      });
    }
  }
  return out;
}

async function findUserByPhone(db, messId, phone) {
  const ph = normPhone(phone);
  if (ph.length < 10) return null;
  const q = query(usersCol(db, messId), where('phone', '==', ph), limit(1));
  const snap = await getDocs(q);
  if (snap.empty) return null;
  const d = snap.docs[0];
  return { id: d.id, ...d.data() };
}

async function findUserByName(db, messId, username) {
  const q = query(
    usersCol(db, messId),
    where('username', '==', username.trim()),
    limit(1),
  );
  const snap = await getDocs(q);
  if (snap.empty) return null;
  const d = snap.docs[0];
  return { id: d.id, ...d.data() };
}

function publicUser(u) {
  return {
    id: u.id,
    display_name: u.displayName,
    username: u.username,
    phone: u.phone || '',
    role: u.role,
    active: u.active !== false,
  };
}

async function createSession(db, messId, userId) {
  const token = newId();
  await setDoc(doc(db, 'sessions', token), {
    messId,
    userId,
    createdAt: Timestamp.now(),
    expiresAt: Timestamp.fromMillis(Date.now() + SESSION_DAYS * 24 * 3600 * 1000),
  });
  return token;
}

// ---------- auth ----------

export async function signupAdmin({ messName, username, password, displayName, phone }) {
  const db = getDb();
  if (!messName || messName.trim().length < 2) throw new Error('মেসের নাম দাও');
  if (!username || username.trim().length < 3)
    throw new Error('ইউজারনেম কমপক্ষে ৩ অক্ষরের হতে হবে');
  if (!password || password.length < 4)
    throw new Error('পাসওয়ার্ড কমপক্ষে ৪ অক্ষরের হতে হবে');
  if (!validPhone(phone)) throw new Error('সঠিক ফোন নাম্বার দাও');
  const ph = normPhone(phone);

  const messId = newId();
  const userId = newId();
  const code = await claimJoinCode(db, messId);

  const batch = writeBatch(db);
  batch.set(doc(db, 'messes', messId), {
    name: messName.trim(),
    joinCode: code,
    createdAt: Timestamp.now(),
  });
  batch.set(doc(db, 'messes', messId, 'users', userId), {
    username: username.trim(),
    passwordHash: await sha256Hex(password),
    displayName: (displayName || '').trim(),
    phone: ph,
    role: 'admin',
    recoveryCodeHash: null,
    createdAt: Timestamp.now(),
  });
  const nowTs = Timestamp.now();
  batch.set(doc(collection(db, 'messes', messId, 'months')), {
    startDate: nowTs,
    endDate: null,
    note: null,
    status: 'open',
    closedAt: null,
    createdAt: nowTs,
  });
  await batch.commit();

  const token = await createSession(db, messId, userId);
  await syncLoginLookup(db, {
    messId,
    userId,
    username: username.trim(),
    phone: ph,
  });
  return {
    token,
    user: {
      id: userId,
      display_name: (displayName || '').trim(),
      username: username.trim(),
      phone: ph,
      role: 'admin',
    },
    mess: { id: messId, name: messName.trim(), join_code: code },
  };
}

export async function login(joinCode, username, password) {
  const db = getDb();
  const code = (joinCode || '').trim().toUpperCase();
  const cSnap = await getDoc(doc(db, 'joinCodes', code));
  if (!cSnap.exists()) throw new Error('ভুল মেস কোড');
  const messId = cSnap.data().messId;

  // একই ঘরে ইউজারনেম বা ফোন নাম্বার — দুটো দিয়েই লগইন চলে।
  let u = await findUserByName(db, messId, username || '');
  if (!u && isPhoneLike(username)) u = await findUserByPhone(db, messId, username);
  if (!u || u.passwordHash !== (await sha256Hex(password || '')))
    throw new Error('ভুল ইউজারনেম বা পাসওয়ার্ড');
  if (u.active === false)
    throw new Error('এই অ্যাকাউন্ট নিষ্ক্রিয় করা হয়েছে — অ্যাডমিনের সাথে যোগাযোগ করো');

  const token = await createSession(db, messId, u.id);
  // পুরনো অ্যাকাউন্টের lookup entry না থাকলে লগইনের সময় বানিয়ে দেয়
  // (ফোন থাকলে ফোন-lookup-ও চালু হয়ে যায়)।
  await syncLoginLookup(db, {
    messId,
    userId: u.id,
    username: u.username,
    phone: u.phone,
  });
  const mSnap = await getDoc(doc(db, 'messes', messId));
  if (!mSnap.exists()) throw new Error('ভুল মেস কোড');
  const m = mSnap.data();
  return {
    token,
    user: publicUser(u),
    mess: { id: messId, name: await messDisplayName(db, messId, m.name), join_code: m.joinCode },
  };
}

export async function logout() {
  try {
    const db = getDb();
    const token = localStorage.getItem('mh_token');
    if (token) await deleteDoc(doc(db, 'sessions', token));
  } catch {
    // logout কখনো error দেখাবে না
  }
}

// ---------- members ----------

export async function members() {
  const { db, mess } = await sessionCtx();
  const snap = await getDocs(query(usersCol(db, mess.id), orderBy('createdAt')));
  return snap.docs.map((d) => publicUser({ id: d.id, ...d.data() }));
}

// ---------- mess name (admin edit) ----------
// firestore.rules mess doc update আটকে রাখে (allow update: if false),
// তাই এডিট করা নাম অ্যাডমিন user doc-এ messDisplayName হিসেবে থাকে
// (users update tokenOk দিয়ে অনুমোদিত)। Rules ভবিষ্যতে খুললে
// renameMess mess doc-ও আপডেট করার চেষ্টা করে।
async function messDisplayName(db, messId, fallback) {
  try {
    const snap = await getDocs(query(usersCol(db, messId), where('role', '==', 'admin')));
    for (const d of snap.docs) {
      const n = d.data().messDisplayName;
      if (n && String(n).trim()) return String(n).trim();
    }
  } catch { /* fallback নামই চলবে */ }
  return fallback;
}

export async function renameMess(newName) {
  const { db, token, me, mess } = await sessionCtx();
  requireAdmin(me);
  const name = String(newName || '').trim();
  if (name.length < 2) throw new Error('মেসের নাম কমপক্ষে ২ অক্ষরের হতে হবে');
  const snap = await getDocs(query(usersCol(db, mess.id), where('role', '==', 'admin')));
  await Promise.all(snap.docs.map((d) =>
    updateDoc(doc(db, 'messes', mess.id, 'users', d.id), { messDisplayName: name, tok: token })));
  try { await updateDoc(doc(db, 'messes', mess.id), { name, tok: token }); } catch { /* rules বন্ধ থাকলে override-ই যথেষ্ট */ }
  await logActivity(db, token, me, mess, { type: 'mess_rename', detail: name, before: { name: mess.name || null }, after: { name } });
  return name;
}

export async function addMember(username, password, displayName, phone) {
  const { db, token, me, mess } = await sessionCtx();
  requireAdmin(me);
  if (!username || username.trim().length < 3)
    throw new Error('ইউজারনেম কমপক্ষে ৩ অক্ষরের হতে হবে');
  if (!password || password.length < 4)
    throw new Error('পাসওয়ার্ড কমপক্ষে ৪ অক্ষরের হতে হবে');
  if (!validPhone(phone)) throw new Error('সঠিক ফোন নাম্বার দাও');
  const ph = normPhone(phone);
  if (await findUserByName(db, mess.id, username))
    throw new Error('এই ইউজারনেমটি ইতিমধ্যে আছে');

  const ref = await addDoc(usersCol(db, mess.id), {
    username: username.trim(),
    passwordHash: await sha256Hex(password),
    displayName: (displayName || '').trim(),
    phone: ph,
    role: 'member',
    recoveryCodeHash: null,
    createdAt: Timestamp.now(),
    tok: token,
  });
  await syncLoginLookup(db, {
    messId: mess.id,
    userId: ref.id,
    username: username.trim(),
    phone: ph,
  });
  await logActivity(db, token, me, mess, { type: 'member_add', target: (displayName || '').trim() });
  return {
    id: ref.id,
    display_name: (displayName || '').trim(),
    username: username.trim(),
    phone: ph,
    role: 'member',
  };
}

// ফোন নাম্বার যোগ/বদল — অ্যাডমিন যেকোনো মেম্বারের, মেম্বার নিজেরটা।
// পুরনো মেসে ফোন ছিল না, তাই এখান থেকেই প্রথমবার যোগ করা যাবে।
export async function setMemberPhone(userId, phone) {
  const { db, token, me, mess } = await sessionCtx();
  if (me.role !== 'admin' && userId !== me.id) throw new Error('FORBIDDEN');
  if (!validPhone(phone)) throw new Error('সঠিক ফোন নাম্বার দাও');
  const ph = normPhone(phone);
  const ref = doc(db, 'messes', mess.id, 'users', userId);
  const snap = await getDoc(ref);
  if (!snap.exists()) throw new Error('NOT_FOUND');
  const old = snap.data();
  await updateDoc(ref, { phone: ph, tok: token });
  const oldPh = normPhone(old.phone);
  if (oldPh && oldPh !== ph)
    await removeLookup(db, 'ph_' + oldPh, mess.id, userId).catch(() => {});
  await syncLoginLookup(db, {
    messId: mess.id,
    userId,
    username: old.username,
    phone: ph,
  });
  await logActivity(db, token, me, mess, { type: 'member_phone', target: old.displayName });
}

// ---------- roles & active ----------

// সক্রিয় অ্যাডমিন সংখ্যা (active ফিল্ড না থাকলে সক্রিয় ধরা হয়)
async function adminCount(db, messId) {
  const snap = await getDocs(
    query(usersCol(db, messId), where('role', '==', 'admin')),
  );
  return snap.docs.filter((d) => d.data().active !== false).length;
}

// মেম্বারকে অ্যাডমিন বানানো / অ্যাডমিনকে মেম্বার করা (শুধু অ্যাডমিন)।
// নিজের পদ নিজে ছাড়লে { selfDemoted: true } — UI রিলোড করবে।
export async function setMemberRole(userId, role) {
  const { db, token, me, mess } = await sessionCtx();
  requireAdmin(me);
  if (role !== 'admin' && role !== 'member') throw new Error('FORBIDDEN');
  const ref = doc(db, 'messes', mess.id, 'users', userId);
  const snap = await getDoc(ref);
  if (!snap.exists()) throw new Error('NOT_FOUND');
  const t = snap.data();
  if (t.active === false && role === 'admin')
    throw new Error('নিষ্ক্রিয় মেম্বারকে অ্যাডমিন করা যাবে না');
  if (t.role === role) return { selfDemoted: false };
  if (role === 'member' && t.role === 'admin') {
    if ((await adminCount(db, mess.id)) <= 1)
      throw new Error('শেষ অ্যাডমিনের পদ বদলানো যাবে না — আগে অন্য কাউকে অ্যাডমিন করো');
  }
  await updateDoc(ref, { role, tok: token });
  await logActivity(db, token, me, mess, { type: 'member_role', target: t.displayName, detail: role, before: { role: t.role || 'member' }, after: { role } });
  return { selfDemoted: userId === me.id && role === 'member' };
}

// মেম্বার নিষ্ক্রিয়/সক্রিয় করা (শুধু অ্যাডমিন)।
// ডিলিটের বদলে নিষ্ক্রিয় — পুরনো খরচ/অ্যাডভান্সের রেকর্ড অটুট থাকে,
// লগইন বন্ধ হয় সাথে সাথে (sessionCtx active চেক করে)।
export async function setMemberActive(userId, active) {
  const { db, token, me, mess } = await sessionCtx();
  requireAdmin(me);
  if (userId === me.id) throw new Error('নিজেকে নিষ্ক্রিয় করা যাবে না');
  const ref = doc(db, 'messes', mess.id, 'users', userId);
  const snap = await getDoc(ref);
  if (!snap.exists()) throw new Error('NOT_FOUND');
  const t = snap.data();
  if (!active && t.role === 'admin' && t.active !== false) {
    if ((await adminCount(db, mess.id)) <= 1)
      throw new Error('শেষ অ্যাডমিনকে নিষ্ক্রিয় করা যাবে না');
  }
  await updateDoc(ref, { active: !!active, tok: token });
  await logActivity(db, token, me, mess, { type: 'member_active', target: t.displayName, detail: active ? 'active' : 'inactive', before: { active: t.active !== false }, after: { active: !!active } });
}

export async function resetMemberPassword(userId, newPassword) {
  const { db, token, me, mess } = await sessionCtx();
  requireAdmin(me);
  if (!newPassword || newPassword.length < 4)
    throw new Error('পাসওয়ার্ড কমপক্ষে ৪ অক্ষরের হতে হবে');
  const tSnap = await getDoc(doc(db, 'messes', mess.id, 'users', userId));
  if (!tSnap.exists()) throw new Error('NOT_FOUND');
  await updateDoc(doc(db, 'messes', mess.id, 'users', userId), {
    passwordHash: await sha256Hex(newPassword),
    tok: token,
  });
  await logActivity(db, token, me, mess, { type: 'member_pw', target: tSnap.data().displayName });
}

// ---------- expenses & advances ----------

export async function submitExpense(amount, category, note, opts = {}) {
  const { db, token, me, mess } = await sessionCtx();
  const items = cleanItems(opts.items);
  if (items) amount = itemsTotal(items);
  if (amount == null || Number(amount) <= 0)
    throw new Error('সঠিক টাকার পরিমাণ দাও');
  const source = opts.source === 'fund' ? 'fund' : 'own';
  const expenseDate = validDateStr(opts.expenseDate) || todayStr();
  const month = await ensureOpenMonth(db, mess.id, token);
  // ফান্ডের খরচ: ফান্ডে যত টাকা আছে ততটুকুই খরচ করা যাবে
  if (source === 'fund') {
    const bal = await currentFundBalance(db, mess.id, month.id);
    if (Number(amount) > bal + 0.5) {
      throw new Error(`ফান্ডে ${Math.round(bal)} টাকা আছে — এর বেশি ফান্ড থেকে খরচ করা যাবে না`);
    }
  }
  const ref = await addDoc(expensesCol(db, mess.id), {
    monthId: month.id,
    submittedBy: me.id,
    submittedByName: me.displayName,
    amount: Number(amount),
    category: (category || '').trim() || 'অন্যান্য',
    note: (note || '').trim() || null,
    source,
    expenseDate,
    ...(items ? { items } : {}),
    status: 'pending',
    reviewedBy: null,
    reviewNote: null,
    createdAt: Timestamp.now(),
    tok: token,
  });
  await logActivity(db, token, me, mess, {
    type: 'expense_add', refId: ref.id, amount: Number(amount),
    category: (category || '').trim() || 'অন্যান্য',
    after: expSnap({ amount, category: (category || '').trim() || 'অন্যান্য',
      note: (note || '').trim() || null, source, expenseDate, items,
      status: 'pending', submittedByName: me.displayName }),
  }, month.id);
  return { id: ref.id, status: 'pending' };
}

export async function reviewExpense(expenseId, approve, note) {
  const { db, token, me, mess } = await sessionCtx();
  requireAdmin(me);
  const ref = doc(db, 'messes', mess.id, 'expenses', expenseId);
  const snap = await getDoc(ref);
  if (!snap.exists() || snap.data().status !== 'pending') return;
  // Approve-এর সময়ও ফান্ড চেক — submit-এর পর ফান্ড কমে গিয়ে থাকতে পারে
  if (approve && snap.data().source === 'fund') {
    const bal = await currentFundBalance(db, mess.id, snap.data().monthId);
    if (Number(snap.data().amount) > bal + 0.5) {
      throw new Error(`ফান্ডে ${Math.round(bal)} টাকা আছে — এই খরচ approve করা যাবে না`);
    }
  }
  await updateDoc(ref, {
    status: approve ? 'approved' : 'rejected',
    reviewedBy: me.id,
    reviewNote: (note || '').trim() || null,
    tok: token,
  });
  const ed = snap.data();
  await logActivity(db, token, me, mess, {
    type: approve ? 'expense_approve' : 'expense_reject', refId: expenseId,
    amount: num(ed.amount), category: ed.category, target: ed.submittedByName,
    before: expSnap(ed),
    after: { ...expSnap(ed), status: approve ? 'approved' : 'rejected',
      reviewedByName: me.displayName, reviewNote: (note || '').trim() || null },
  }, ed.monthId);
}

export async function recordAdvance(memberId, amount, note) {
  const { db, token, me, mess } = await sessionCtx();
  requireAdmin(me);
  if (amount == null || Number(amount) <= 0)
    throw new Error('সঠিক টাকার পরিমাণ দাও');
  const tSnap = await getDoc(doc(db, 'messes', mess.id, 'users', memberId));
  if (!tSnap.exists()) throw new Error('NOT_FOUND');
  const month = await ensureOpenMonth(db, mess.id, token);
  const ref = await addDoc(advancesCol(db, mess.id), {
    monthId: month.id,
    memberId,
    amount: Number(amount),
    collectedBy: me.id,
    note: (note || '').trim() || null,
    createdAt: Timestamp.now(),
    tok: token,
  });
  await logActivity(db, token, me, mess, {
    type: 'advance_add', refId: ref.id, amount: Number(amount),
    target: tSnap.data().displayName,
    after: advSnap({ amount, note: (note || '').trim() || null }, tSnap.data().displayName),
  }, month.id);
  return { id: ref.id };
}

// ---------- edit / delete (শুধু অ্যাডমিন) ----------
// ভুল খরচ/অ্যাডভান্স ঠিক করা — চলতি মাস বা বন্ধ মাস, দুটোতেই কাজ করে
// (ইতিহাস raw রেকর্ড থেকে live হিসাব হয়, তাই auto ঠিক হয়ে যায়)।

export async function updateExpense(expenseId, { amount, category, note, source, expenseDate, items }) {
  const { db, token, me, mess } = await sessionCtx();
  requireAdmin(me);
  // আইটেম মোডে মোট টাকাই amount — যাচাইয়ের আগেই হিসাব করতে হবে,
  // নাহলে একক টাকার ঘর খালি থাকলে ভুল এরর আসে (2026-12-22)
  const clean = items === undefined ? undefined : cleanItems(items);
  if (clean) amount = itemsTotal(clean);
  if (amount == null || Number(amount) <= 0)
    throw new Error('সঠিক টাকার পরিমাণ দাও');
  if (!category || !String(category).trim())
    throw new Error('ক্যাটাগরি দাও');
  const ref = doc(db, 'messes', mess.id, 'expenses', expenseId);
  const snap = await getDoc(ref);
  if (!snap.exists()) throw new Error('NOT_FOUND');
  const upd = {
    amount: Number(amount),
    category: String(category).trim(),
    note: (note || '').trim() || null,
    tok: token,
  };
  if (source === 'own' || source === 'fund') upd.source = source;
  const vd = validDateStr(expenseDate);
  if (vd) upd.expenseDate = vd;
  if (items !== undefined) upd.items = clean;
  await updateDoc(ref, upd);
  const oldE = snap.data();
  await logActivity(db, token, me, mess, {
    type: 'expense_edit', refId: expenseId, amount: Number(amount),
    category: String(category).trim(), target: oldE.submittedByName,
    before: expSnap(oldE),
    after: expSnap({ ...oldE, ...upd, items: items !== undefined ? clean : oldE.items }),
  }, oldE.monthId);
}

export async function deleteExpense(expenseId) {
  const { db, token, me, mess } = await sessionCtx();
  requireAdmin(me);
  const ref = doc(db, 'messes', mess.id, 'expenses', expenseId);
  const snap = await getDoc(ref);
  if (!snap.exists()) throw new Error('NOT_FOUND');
  const ed = snap.data();
  await deleteDoc(ref);
  await logActivity(db, token, me, mess, {
    type: 'expense_delete', refId: expenseId, amount: num(ed.amount),
    category: ed.category, target: ed.submittedByName, before: expSnap(ed),
  }, ed.monthId);
}

export async function updateAdvance(advanceId, { amount, note }) {
  const { db, token, me, mess } = await sessionCtx();
  requireAdmin(me);
  if (amount == null || Number(amount) <= 0)
    throw new Error('সঠিক টাকার পরিমাণ দাও');
  const ref = doc(db, 'messes', mess.id, 'advances', advanceId);
  const snap = await getDoc(ref);
  if (!snap.exists()) throw new Error('NOT_FOUND');
  const oldA = snap.data();
  const mSnapA = await getDoc(doc(db, 'messes', mess.id, 'users', oldA.memberId)).catch(() => null);
  const mNameA = mSnapA && mSnapA.exists() ? mSnapA.data().displayName : null;
  await updateDoc(ref, {
    amount: Number(amount),
    note: (note || '').trim() || null,
    tok: token,
  });
  await logActivity(db, token, me, mess, {
    type: 'advance_edit', refId: advanceId, amount: Number(amount), target: mNameA,
    before: advSnap(oldA, mNameA),
    after: advSnap({ amount, note: (note || '').trim() || null }, mNameA),
  }, oldA.monthId);
}

export async function deleteAdvance(advanceId) {
  const { db, token, me, mess } = await sessionCtx();
  requireAdmin(me);
  const ref = doc(db, 'messes', mess.id, 'advances', advanceId);
  const snap = await getDoc(ref);
  if (!snap.exists()) throw new Error('NOT_FOUND');
  const ad = snap.data();
  const mSnapD = await getDoc(doc(db, 'messes', mess.id, 'users', ad.memberId)).catch(() => null);
  const mNameD = mSnapD && mSnapD.exists() ? mSnapD.data().displayName : null;
  await deleteDoc(ref);
  await logActivity(db, token, me, mess, {
    type: 'advance_delete', refId: advanceId, amount: num(ad.amount), target: mNameD,
    before: advSnap(ad, mNameD),
  }, ad.monthId);
}

// বন্ধ মাসের raw রেকর্ড (শুধু অ্যাডমিন) — ভুল ঠিক করার জন্য
export async function monthRecords(monthId) {
  const { db, me, mess } = await sessionCtx();
  requireAdmin(me);
  const [eSnap, aSnap, uSnap] = await Promise.all([
    getDocs(query(expensesCol(db, mess.id), where('monthId', '==', monthId))),
    getDocs(query(advancesCol(db, mess.id), where('monthId', '==', monthId))),
    getDocs(query(usersCol(db, mess.id), orderBy('createdAt'))),
  ]);
  const users = uSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const uname = (id) => (users.find((x) => x.id === id) || {}).displayName || '?';
  const byTime = (a, b) => b.createdAt.toMillis() - a.createdAt.toMillis();
  return {
    expenses: eSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort(byTime)
      .map((e) => ({
        id: e.id,
        amount: num(e.amount),
        category: e.category,
        note: e.note,
        by: e.submittedByName || uname(e.submittedBy),
        byId: e.submittedBy,
        status: e.status,
        source: e.source === 'fund' ? 'fund' : 'own',
        expenseDate: e.expenseDate || null,
        items: Array.isArray(e.items) ? e.items : null,
        at: iso(e.createdAt),
      })),
    advances: aSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort(byTime)
      .map((a) => ({
        id: a.id,
        amount: num(a.amount),
        note: a.note,
        memberId: a.memberId,
        memberName: uname(a.memberId),
        at: iso(a.createdAt),
      })),
  };
}

// ---------- payments (ফান্ডে জমা / ফান্ড থেকে পরিশোধ) ----------
// kind 'in': মেম্বার → ফান্ডে জমা দিলো; 'out': ফান্ড → মেম্বারকে দিলো।

export async function recordPayment(monthId, memberId, kind, amount, note, paymentDate) {
  const { db, token, me, mess } = await sessionCtx();
  requireAdmin(me);
  if (kind !== 'in' && kind !== 'out') throw new Error('FORBIDDEN');
  if (amount == null || Number(amount) <= 0)
    throw new Error('সঠিক টাকার পরিমাণ দাও');
  const uSnap = await getDoc(doc(db, 'messes', mess.id, 'users', memberId));
  if (!uSnap.exists()) throw new Error('NOT_FOUND');
  const mSnap = await getDoc(doc(db, 'messes', mess.id, 'months', monthId));
  if (!mSnap.exists()) throw new Error('NOT_FOUND');
  // Overpayment প্রতিরোধ: বাকির চেয়ে বেশি রেকর্ড করা যাবে না
  const amt = Number(amount);
  const [uAllSnap, eSnap, aSnap, pSnap] = await Promise.all([
    getDocs(query(usersCol(db, mess.id), orderBy('createdAt'))),
    getDocs(query(expensesCol(db, mess.id), where('monthId', '==', monthId))),
    getDocs(query(advancesCol(db, mess.id), where('monthId', '==', monthId))),
    getDocs(query(paymentsCol(db, mess.id), where('monthId', '==', monthId))),
  ]);
  const users = uAllSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const expenses = eSnap.docs.map((d) => d.data());
  const advances = aSnap.docs.map((d) => d.data());
  const payments = pSnap.docs.map((d) => d.data());
  const members = users.map((u) => {
    const ownExp = expenses.filter(
      (e) => e.submittedBy === u.id && e.status === 'approved' && e.source !== 'fund',
    );
    return {
      id: u.id,
      display_name: u.displayName,
      paid: expenses
        .filter((e) => e.submittedBy === u.id && e.status === 'approved')
        .reduce((s, e) => s + num(e.amount), 0),
      paidOwn: ownExp.reduce((s, e) => s + num(e.amount), 0),
      advance: advances
        .filter((a) => a.memberId === u.id)
        .reduce((s, a) => s + num(a.amount), 0),
    };
  });
  const fs = fundSettlement(members, payments);
  let remaining = 0;
  if (kind === 'in') {
    const d = (fs.debtors || []).find((x) => x.id === memberId);
    remaining = d ? d.remaining : 0;
  } else {
    const c = (fs.creditors || []).find((x) => x.id === memberId);
    remaining = c ? c.remaining : 0;
  }
  if (amt > remaining + 0.5) {
    throw new Error(`বাকি ${Math.round(remaining)} টাকার বেশি রেকর্ড করা যাবে না`);
  }
  const payRef = await addDoc(paymentsCol(db, mess.id), {
    monthId,
    memberId,
    kind,
    amount: amt,
    note: (note || '').trim() || null,
    paymentDate: validDateStr(paymentDate) || todayStr(),
    recordedBy: me.id,
    createdAt: Timestamp.now(),
    tok: token,
  });
  await logActivity(db, token, me, mess, {
    type: 'payment_add', refId: payRef.id, amount: amt, detail: kind,
    target: uSnap.data().displayName,
    after: paySnap({ amount: amt, kind, note: (note || '').trim() || null,
      paymentDate: validDateStr(paymentDate) || todayStr() }, uSnap.data().displayName),
  }, monthId);
}

export async function deletePayment(paymentId) {
  const { db, token, me, mess } = await sessionCtx();
  requireAdmin(me);
  const ref = doc(db, 'messes', mess.id, 'payments', paymentId);
  const snap = await getDoc(ref);
  if (!snap.exists()) throw new Error('NOT_FOUND');
  const pd = snap.data();
  const mSnapP = await getDoc(doc(db, 'messes', mess.id, 'users', pd.memberId)).catch(() => null);
  const mNameP = mSnapP && mSnapP.exists() ? mSnapP.data().displayName : null;
  await deleteDoc(ref);
  await logActivity(db, token, me, mess, {
    type: 'payment_delete', refId: paymentId, amount: num(pd.amount), detail: pd.kind,
    target: mNameP, before: paySnap(pd, mNameP),
  }, pd.monthId);
}

// ---------- fund settlement ----------
// ফান্ড = মোট অ্যাডভান্স (অ্যাডমিনের কাছে জমা)।
// যারা দেবে → ফান্ডে জমা দেবে; যারা পাবে → ফান্ড থেকে পাবে।
export function fundSettlement(members, payments) {
  const total = members.reduce((s, m) => s + Number(m.paid), 0);
  const share = members.length ? total / members.length : 0;
  const fundTotal = members.reduce((s, m) => s + Number(m.advance), 0);
  // ফান্ড থেকে খরচ হওয়া টাকা (actual fund balance-এর জন্য)
  const fundSpent = members.reduce((s, m) => {
    const paid = Number(m.paid) || 0;
    const own = m.paidOwn != null ? Number(m.paidOwn) : paid;
    return s + Math.max(0, paid - own);
  }, 0);
  const fundBalance = fundTotal - fundSpent;
  const paidIn = {};
  const paidOut = {};
  for (const p of payments || []) {
    const amt = Number(p.amount) || 0;
    if (p.kind === 'in') paidIn[p.memberId] = (paidIn[p.memberId] || 0) + amt;
    else paidOut[p.memberId] = (paidOut[p.memberId] || 0) + amt;
  }
  const rows = members.map((m) => {
    // ফান্ডের টাকায় করা খরচ contribution-এ গোনা হয় না (double-count fix)
    const ownPaid = m.paidOwn != null ? Number(m.paidOwn) : Number(m.paid);
    const contributed = ownPaid + Number(m.advance);
    const balance = contributed - share;
    // পেমেন্ট বাদে net ব্যালেন্স
    let netBalance = balance;
    if (balance < -0.5) netBalance = balance + (paidIn[m.id] || 0);
    else if (balance > 0.5) netBalance = balance - (paidOut[m.id] || 0);
    return { ...m, contributed, share, balance, netBalance };
  });
  const debtors = [];
  const creditors = [];
  for (const r of rows) {
    if (r.balance < -0.5) {
      const owe = -r.balance;
      const done = paidIn[r.id] || 0;
      debtors.push({ ...r, owe, paid: done, remaining: Math.max(0, owe - done) });
    } else if (r.balance > 0.5) {
      const get = r.balance;
      const done = paidOut[r.id] || 0;
      creditors.push({ ...r, get, paid: done, remaining: Math.max(0, get - done) });
    }
  }
  debtors.sort((a, b) => b.remaining - a.remaining);
  creditors.sort((a, b) => b.remaining - a.remaining);
  return {
    rows,
    total,
    share,
    fundTotal,
    fundBalance,
    fundSpent,
    debtors,
    creditors,
    dueIn: debtors.reduce((s, d) => s + d.remaining, 0),
    dueOut: creditors.reduce((s, c) => s + c.remaining, 0),
  };
}

// ---------- split expense ----------
// একটা খরচ একাধিক মেম্বারের মধ্যে ভাগ — প্রত্যেকের নামে আলাদা রেকর্ড
// (একই splitGroup), সব pending হয়ে অ্যাডমিনের অনুমোদনের জন্য যাবে।

export async function submitSplitExpense({ amount, category, note, splits, source, expenseDate }) {
  const { db, token, me, mess } = await sessionCtx();
  if (!splits || splits.length < 2)
    throw new Error('কমপক্ষে ২ জন সিলেক্ট করো');
  for (const s of splits) {
    if (!s.memberId || !(Number(s.amount) > 0))
      throw new Error('সবার ভাগে সঠিক টাকা দাও');
  }
  const splitTotal = splits.reduce((x, s) => x + Number(s.amount), 0);
  if (amount != null && Math.abs(Number(amount) - splitTotal) > 0.01)
    throw new Error('ভাগের যোগফল মোট টাকার সমান হতে হবে');
  const src = source === 'fund' ? 'fund' : 'own';
  const expDate = validDateStr(expenseDate) || todayStr();
  const month = await ensureOpenPeriod(db, mess.id, token);
  // ফান্ডের split খরচ: ফান্ডে যত টাকা আছে ততটুকুই
  if (src === 'fund') {
    const bal = await currentFundBalance(db, mess.id, month.id);
    if (splitTotal > bal + 0.5) {
      throw new Error(`ফান্ডে ${Math.round(bal)} টাকা আছে — এর বেশি ফান্ড থেকে খরচ করা যাবে না`);
    }
  }
  const uSnap = await getDocs(query(usersCol(db, mess.id), orderBy('createdAt')));
  const users = uSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const groupId = newId();
  const batch = writeBatch(db);
  splits.forEach((s, i) => {
    const u = users.find((x) => x.id === s.memberId);
    if (!u || u.active === false) throw new Error('NOT_FOUND');
    const ref = doc(collection(db, 'messes', mess.id, 'expenses'));
    batch.set(ref, {
      monthId: month.id,
      submittedBy: s.memberId,
      submittedByName: u.displayName,
      amount: Number(s.amount),
      category: (category || '').trim() || 'অন্যান্য',
      note: (note || '').trim() || null,
      source: src,
      expenseDate: expDate,
      status: 'pending',
      splitGroup: groupId,
      splitIndex: i,
      splitCount: splits.length,
      reviewedBy: null,
      reviewNote: null,
      createdAt: Timestamp.now(),
      tok: token,
    });
  });
  await batch.commit();
  await logActivity(db, token, me, mess, {
    type: 'expense_add', amount: splitTotal,
    category: (category || '').trim() || 'অন্যান্য', detail: 'split',
    after: { amount: splitTotal, category: (category || '').trim() || 'অন্যান্য',
      note: (note || '').trim() || null, source: src, expenseDate: expDate,
      status: 'pending', submittedByName: me.displayName,
      splits: splits.map((x) => ({
        name: (users.find((u) => u.id === x.memberId) || {}).displayName || '?',
        amount: Number(x.amount),
      })) },
  }, month.id);
  return { groupId, count: splits.length };
}

export async function closePeriod(opts = {}) {
  const { db, token, me, mess } = await sessionCtx();
  requireAdmin(me);
  const snap = await getDocs(
    query(monthsCol(db, mess.id), where('status', '==', 'open')),
  );
  if (snap.empty) throw new Error('কোনো খোলা পিরিয়ড নেই');
  const docs = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  docs.sort((a, b) => periodStartMs(a) - periodStartMs(b));
  const cur = docs[0];

  const now = Timestamp.now();
  // নতুন: অ্যাডমিন চাইলে শুরু–শেষ তারিখ বেছে ক্লোজ করতে পারে।
  // তারিখ না দিলে আগের আচরণই (আজ পর্যন্ত ক্লোজ, কাল থেকে নতুন)।
  const selStart = opts.startDate ? validDateStr(opts.startDate) : null;
  const selEnd = opts.endDate ? validDateStr(opts.endDate) : null;
  if ((opts.startDate && !selStart) || (opts.endDate && !selEnd)) {
    throw new Error('তারিখ ঠিক দাও');
  }
  if (selStart && selEnd && selStart > selEnd) {
    throw new Error('শুরুর তারিখ শেষের তারিখের পরে হতে পারবে না');
  }
  const parseLocal = (ds, endOfDay) => {
    const [y, m, d] = ds.split('-').map(Number);
    return endOfDay ? new Date(y, m - 1, d, 23, 59, 59) : new Date(y, m - 1, d);
  };
  const startMs = selStart ? parseLocal(selStart).getTime() : periodStartMs(cur);
  const endDateObj = selEnd ? parseLocal(selEnd, true) : now.toDate();
  const endMs = endDateObj.getTime();
  const nextDay = new Date(endDateObj.getFullYear(), endDateObj.getMonth(), endDateObj.getDate() + 1);
  const newRef = doc(collection(db, 'messes', mess.id, 'months'));
  const batch = writeBatch(db);
  batch.update(doc(db, 'messes', mess.id, 'months', cur.id), {
    status: 'closed',
    ...(selStart ? { startDate: Timestamp.fromDate(parseLocal(selStart)) } : {}),
    endDate: Timestamp.fromDate(endDateObj),
    closedAt: now,
    tok: token,
  });
  batch.set(newRef, {
    startDate: Timestamp.fromDate(nextDay),
    endDate: null,
    note: null,
    status: 'open',
    closedAt: null,
    createdAt: now,
    tok: token,
  });
  // শেষ তারিখের পরের রেকর্ড নতুন পিরিয়ডে যাবে — ডেটা মুছবে না।
  if (selEnd) {
    const [eSnap, aSnap, pSnap] = await Promise.all([
      getDocs(query(expensesCol(db, mess.id), where('monthId', '==', cur.id))),
      getDocs(query(advancesCol(db, mess.id), where('monthId', '==', cur.id))),
      getDocs(query(paymentsCol(db, mess.id), where('monthId', '==', cur.id))),
    ]);
    const dateOf = (data, field) => {
      if (field && validDateStr(data[field])) return data[field];
      const c = data.createdAt && data.createdAt.toDate ? data.createdAt.toDate() : null;
      return c ? `${c.getFullYear()}-${String(c.getMonth() + 1).padStart(2, '0')}-${String(c.getDate()).padStart(2, '0')}` : null;
    };
    const move = (snap2, colFn, field) => {
      snap2.docs.forEach((d) => {
        const ds = dateOf(d.data(), field);
        if (ds && ds > selEnd) {
          batch.update(doc(colFn(db, mess.id), d.id), { monthId: newRef.id, tok: token });
        }
      });
    };
    move(eSnap, expensesCol, 'expenseDate');
    move(aSnap, advancesCol, null);
    move(pSnap, paymentsCol, 'paymentDate');
  }
  await batch.commit();
  await logActivity(db, token, me, mess, { type: 'period_close' }, newRef.id);
  return { closedId: cur.id, startMs, endMs };
}

// পুরনো নামে wrapper
export async function closeMonth() {
  const r = await closePeriod();
  return { closed: periodRangeLabel(r.startMs, r.endMs, 'bn'), new_month: '' };
}

export async function setPeriodNote(monthId, note) {
  const { db, token, me, mess } = await sessionCtx();
  requireAdmin(me);
  const ref = doc(db, 'messes', mess.id, 'months', monthId);
  const snap = await getDoc(ref);
  if (!snap.exists()) throw new Error('NOT_FOUND');
  await updateDoc(ref, { note: (note || '').trim() || null, tok: token });
  await logActivity(db, token, me, mess, { type: 'period_note', detail: (note || '').trim(), before: { note: snap.data().note || null }, after: { note: (note || '').trim() || null } }, monthId);
}

// চলমান (open) পিরিয়ডের raw ডকুমেন্ট — শিরোনাম এডিট ডায়ালগের জন্য
export async function openPeriod() {
  const { db, mess } = await sessionCtx();
  const snap = await freshDocs(
    query(monthsCol(db, mess.id), where('status', '==', 'open')),
  );
  if (snap.empty) return null;
  const docs = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  docs.sort((a, b) => periodStartMs(b) - periodStartMs(a));
  return docs[0];
}

// পিরিয়ডের কাস্টম শিরোনাম (admin) — খালি দিলে null, অর্থাৎ অটো লেখায় ফিরে যাবে
export async function setPeriodTitle(monthId, title) {
  const { db, token, me, mess } = await sessionCtx();
  requireAdmin(me);
  const ref = doc(db, 'messes', mess.id, 'months', monthId);
  const snap = await getDoc(ref);
  if (!snap.exists()) throw new Error('NOT_FOUND');
  const saved = (title || '').trim() || null;
  await updateDoc(ref, { customTitle: saved, tok: token });
  await logActivity(db, token, me, mess, { type: 'period_title', detail: saved || '', before: { title: snap.data().customTitle || null }, after: { title: saved } }, monthId);
  return saved;
}

// ---------- dashboard & history ----------

// সার্ভার থেকে টাটকা ডেটা (ক্যাশ নয়) — অনুমোদনের পর সাথে সাথে
// আপডেট দেখানোর জন্য। অফলাইন হলে ক্যাশে ফিরে যায়।
async function freshDocs(q) {
  try {
    return await getDocsFromServer(q);
  } catch {
    return getDocs(q);
  }
}

// তারিখ ধরে বাজার: from–to (YYYY-MM-DD, দুই প্রান্তসহ) সব পিরিয়ড মিলিয়ে।
// শুধু পড়ে — কোনো ডেটা বদলায় না।
export async function expensesByDate(from, to) {
  const { db, me, mess } = await sessionCtx();
  const f = validDateStr(from);
  const t2 = validDateStr(to);
  if (!f || !t2) throw new Error('তারিখ ঠিক দাও');
  const [lo, hi] = f <= t2 ? [f, t2] : [t2, f];
  const snap = await freshDocs(
    query(
      expensesCol(db, mess.id),
      where('expenseDate', '>=', lo),
      where('expenseDate', '<=', hi),
    ),
  );
  const isAdmin = me.role === 'admin';
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((e) => e.status === 'approved' || isAdmin || e.submittedBy === me.id)
    .sort((a, b) =>
      String(a.expenseDate || '').localeCompare(String(b.expenseDate || '')) ||
      (a.createdAt?.toMillis?.() || 0) - (b.createdAt?.toMillis?.() || 0),
    )
    .map((e) => ({
      id: e.id,
      amount: num(e.amount),
      category: e.category,
      note: e.note,
      by: e.submittedByName,
      byId: e.submittedBy,
      source: e.source === 'fund' ? 'fund' : 'own',
      expenseDate: e.expenseDate || null,
      items: Array.isArray(e.items) ? e.items : null,
      status: e.status,
      at: iso(e.createdAt),
    }));
}

// লাইভ আপডেট: অন্য ফোনে অনুমোদন/খরচ/অ্যাডভান্স বদলালেই onChange ডাকে।
// প্রথম snapshot (বর্তমান অবস্থা) বাদ — শুধু পরের বদলে ডাকে।
export async function watchMess(onChange) {
  const { db, mess } = await sessionCtx();
  const cols = [
    expensesCol(db, mess.id),
    advancesCol(db, mess.id),
    paymentsCol(db, mess.id),
    monthsCol(db, mess.id),
    usersCol(db, mess.id),
  ];
  const unsubs = cols.map((c) => {
    let first = true;
    return onSnapshot(
      c,
      () => {
        if (first) { first = false; return; }
        onChange();
      },
      () => {},
    );
  });
  // মেসের নাম বদলালেও সাথে সাথে আপডেট
  let firstMess = true;
  unsubs.push(onSnapshot(doc(db, 'messes', mess.id), () => {
    if (firstMess) { firstMess = false; return; }
    onChange();
  }, () => {}));
  return () => unsubs.forEach((u) => u());
}

export async function dashboard() {
  const { db, token, me, mess } = await sessionCtx();

  const mSnap = await freshDocs(
    query(monthsCol(db, mess.id), where('status', '==', 'open')),
  );
  let month;
  if (mSnap.empty) {
    month = await ensureOpenPeriod(db, mess.id, token);
  } else {
    const docs = mSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
    docs.sort((a, b) => periodStartMs(b) - periodStartMs(a));
    month = docs[0];
  }

  const [uSnap, eSnap, aSnap, pSnap] = await Promise.all([
    freshDocs(query(usersCol(db, mess.id), orderBy('createdAt'))),
    freshDocs(query(expensesCol(db, mess.id), where('monthId', '==', month.id))),
    freshDocs(query(advancesCol(db, mess.id), where('monthId', '==', month.id))),
    freshDocs(query(paymentsCol(db, mess.id), where('monthId', '==', month.id))),
  ]);
  const users = uSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const expenses = eSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => b.createdAt.toMillis() - a.createdAt.toMillis());
  const advances = aSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const payments = pSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => b.createdAt.toMillis() - a.createdAt.toMillis());

  const isAdmin = me.role === 'admin';
  const visible = (e) => isAdmin || e.submittedBy === me.id;

  const members = users.map((u) => {
    const ownExp = expenses.filter(
      (e) => e.submittedBy === u.id && e.status === 'approved' && e.source !== 'fund',
    );
    return {
      id: u.id,
      display_name: u.displayName,
      role: u.role,
      active: u.active !== false,
      paid: expenses
        .filter((e) => e.submittedBy === u.id && e.status === 'approved')
        .reduce((s, e) => s + num(e.amount), 0),
      paidOwn: ownExp.reduce((s, e) => s + num(e.amount), 0),
      advance: advances
        .filter((a) => a.memberId === u.id)
        .reduce((s, a) => s + num(a.amount), 0),
    };
  });

  const expJson = (e) => ({
    id: e.id,
    amount: num(e.amount),
    category: e.category,
    note: e.note,
    by: e.submittedByName,
    byId: e.submittedBy,
    source: e.source === 'fund' ? 'fund' : 'own',
    expenseDate: e.expenseDate || null,
    items: Array.isArray(e.items) ? e.items : null,
    at: iso(e.createdAt),
  });

  const payJson = (p) => ({
    id: p.id,
    memberId: p.memberId,
    kind: p.kind,
    amount: num(p.amount),
    note: p.note,
    paymentDate: p.paymentDate || null,
    at: iso(p.createdAt),
  });

  const byCatMap = {};
  expenses
    .filter((e) => e.status === 'approved')
    .forEach((e) => {
      const c = e.category || 'অন্যান্য';
      byCatMap[c] = (byCatMap[c] || 0) + num(e.amount);
    });
  const byCategory = Object.entries(byCatMap)
    .map(([category, total]) => ({ category, total }))
    .sort((a, b) => b.total - a.total);

  return {
    month: {
      id: month.id,
      status: month.status,
      year: month.year || null,
      month: month.month || null,
      startDate: iso(month.startDate) || null,
      endDate: iso(month.endDate) || null,
      closedAt: iso(month.closedAt),
      createdAt: iso(month.createdAt),
      note: month.note || null,
      customTitle: month.customTitle || null,
    },
    role: me.role,
    members,
    pending: expenses
      .filter((e) => e.status === 'pending' && visible(e))
      .map(expJson),
    recent: expenses
      .filter((e) => e.status !== 'pending' && visible(e))
      .slice(0, 30)
      .map((e) => ({ ...expJson(e), status: e.status })),
    advances: isAdmin
      ? advances
          .slice()
          .sort((a, b) => b.createdAt.toMillis() - a.createdAt.toMillis())
          .map((a) => {
            const um = users.find((x) => x.id === a.memberId);
            return {
              id: a.id,
              amount: num(a.amount),
              note: a.note,
              memberId: a.memberId,
              memberName: um ? um.displayName : '?',
              at: iso(a.createdAt),
            };
          })
      : [],
    payments: payments.map(payJson),
    approvedExpenses: expenses
      .filter((e) => e.status === 'approved')
      .map(expJson)
      .sort((a, b) => (a.expenseDate || a.at || '').localeCompare(b.expenseDate || b.at || '')),
    byCategory,
    totals: {
      approved: expenses
        .filter((e) => e.status === 'approved')
        .reduce((s, e) => s + num(e.amount), 0),
      pending: expenses
        .filter((e) => e.status === 'pending')
        .reduce((s, e) => s + num(e.amount), 0),
      advances: advances.reduce((s, a) => s + num(a.amount), 0),
    },
  };
}

export async function monthHistory() {
  const { db, mess } = await sessionCtx();
  const [mSnap, uSnap] = await Promise.all([
    freshDocs(query(monthsCol(db, mess.id), where('status', '==', 'closed'))),
    freshDocs(query(usersCol(db, mess.id), orderBy('createdAt'))),
  ]);
  const months = mSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => periodStartMs(b) - periodStartMs(a));
  const users = uSnap.docs.map((d) => ({ id: d.id, ...d.data() }));

  const out = [];
  for (const m of months) {
    const [eSnap, aSnap, pSnap] = await Promise.all([
      freshDocs(query(expensesCol(db, mess.id), where('monthId', '==', m.id))),
      freshDocs(query(advancesCol(db, mess.id), where('monthId', '==', m.id))),
      freshDocs(query(paymentsCol(db, mess.id), where('monthId', '==', m.id))),
    ]);
    const expenses = eSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const advances = aSnap.docs.map((d) => d.data());
    const payments = pSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const byCatMap = {};
    expenses
      .filter((e) => e.status === 'approved')
      .forEach((e) => {
        const c = e.category || 'অন্যান্য';
        byCatMap[c] = (byCatMap[c] || 0) + num(e.amount);
      });
    out.push({
      id: m.id,
      status: m.status,
      year: m.year || null,
      month: m.month || null,
      startDate: iso(m.startDate) || null,
      endDate: iso(m.endDate) || null,
      createdAt: iso(m.createdAt),
      note: m.note || null,
      customTitle: m.customTitle || null,
      closed_at: iso(m.closedAt),
      total_expense: expenses
        .filter((e) => e.status === 'approved')
        .reduce((s, e) => s + num(e.amount), 0),
      total_advance: advances.reduce((s, a) => s + num(a.amount), 0),
      expenses: expenses
        .filter((e) => e.status === 'approved')
        .map((e) => ({
          id: e.id || null,
          amount: num(e.amount),
          category: e.category,
          note: e.note,
          by: e.submittedByName,
          byId: e.submittedBy,
          source: e.source === 'fund' ? 'fund' : 'own',
          expenseDate: e.expenseDate || null,
          items: Array.isArray(e.items) ? e.items : null,
          at: iso(e.createdAt),
        }))
        .sort((a, b) => (a.expenseDate || a.at || '').localeCompare(b.expenseDate || b.at || '')),
      byCategory: Object.entries(byCatMap)
        .map(([category, total]) => ({ category, total }))
        .sort((a, b) => b.total - a.total),
      payments: payments.map((p) => ({
        id: p.id,
        memberId: p.memberId,
        kind: p.kind,
        amount: num(p.amount),
        note: p.note,
        paymentDate: p.paymentDate || null,
        at: iso(p.createdAt),
      })),
      members: users.map((u) => ({
        id: u.id,
        display_name: u.displayName,
        role: u.role,
        active: u.active,
        paid: expenses
          .filter((e) => e.submittedBy === u.id && e.status === 'approved')
          .reduce((s, e) => s + num(e.amount), 0),
        paidOwn: expenses
          .filter((e) => e.submittedBy === u.id && e.status === 'approved' && e.source !== 'fund')
          .reduce((s, e) => s + num(e.amount), 0),
        advance: advances
          .filter((a) => a.memberId === u.id)
          .reduce((s, a) => s + num(a.amount), 0),
      })),
    });
  }
  return out;
}

// হিস্ট্রি: লগ করা অ্যাকশন + পুরনো রেকর্ড থেকে তৈরি এন্ট্রি (backfill)।
// সব মেম্বার দেখতে পায়। শুধু পড়ে — ডেটা বদলায় না।
export async function activityLog() {
  const { db, me, mess } = await sessionCtx();
  const [mSnap, eSnap, aSnap, pSnap, uSnap] = await Promise.all([
    freshDocs(monthsCol(db, mess.id)),
    freshDocs(expensesCol(db, mess.id)),
    freshDocs(advancesCol(db, mess.id)),
    freshDocs(paymentsCol(db, mess.id)),
    freshDocs(query(usersCol(db, mess.id), orderBy('createdAt'))),
  ]);
  const users = uSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const uname = (id) => (users.find((x) => x.id === id) || {}).displayName || '?';
  const logged = mSnap.docs.flatMap((d) =>
    Array.isArray(d.data().activity) ? d.data().activity : []);
  const loggedKeys = new Set(logged.filter((a) => a.refId).map((a) => `${a.type}:${a.refId}`));
  const ms = (ts) => (ts && ts.toMillis ? ts.toMillis() : 0);
  // এখনকার রেকর্ড: পুরনো এন্ট্রিতে আইটেম/অনুমোদনকারী না থাকলে এখান থেকে
  // দেখানো যাবে (UI-তে 'এখনকার রেকর্ড' বলে সৎভাবে লেখা থাকবে)।
  const recByRef = {};
  eSnap.docs.forEach((d) => {
    const e = d.data();
    recByRef[d.id] = { ...expSnap(e), submittedByName: e.submittedByName || uname(e.submittedBy),
      reviewedByName: e.reviewedBy ? uname(e.reviewedBy) : null,
      reviewNote: e.reviewNote || null, createdAt: ms(e.createdAt) };
  });
  aSnap.docs.forEach((d) => {
    const a = d.data();
    recByRef[d.id] = { ...advSnap(a, uname(a.memberId)), createdAt: ms(a.createdAt) };
  });
  pSnap.docs.forEach((d) => {
    const pmt = d.data();
    recByRef[d.id] = { ...paySnap(pmt, uname(pmt.memberId)), createdAt: ms(pmt.createdAt) };
  });
  const derived = [];
  eSnap.docs.forEach((d) => {
    const e = d.data();
    if (!loggedKeys.has(`expense_add:${d.id}`)) {
      derived.push({
        id: `d-${d.id}`, at: ms(e.createdAt), type: 'expense_add', refId: d.id,
        byId: e.submittedBy, by: e.submittedByName || uname(e.submittedBy),
        amount: num(e.amount), category: e.category,
      });
    }
  });
  aSnap.docs.forEach((d) => {
    const a = d.data();
    if (!loggedKeys.has(`advance_add:${d.id}`)) {
      derived.push({
        id: `d-${d.id}`, at: ms(a.createdAt), type: 'advance_add', refId: d.id,
        byId: a.collectedBy, by: uname(a.collectedBy),
        amount: num(a.amount), target: uname(a.memberId),
      });
    }
  });
  pSnap.docs.forEach((d) => {
    const pmt = d.data();
    if (!loggedKeys.has(`payment_add:${d.id}`)) {
      derived.push({
        id: `d-${d.id}`, at: ms(pmt.createdAt), type: 'payment_add', refId: d.id,
        byId: pmt.recordedBy, by: uname(pmt.recordedBy),
        amount: num(pmt.amount), detail: pmt.kind, target: uname(pmt.memberId),
      });
    }
  });
  // payment_add লগে refId নেই — একই সময়ের কাছাকাছি ডুপ্লিকেট বাদ
  const loggedPay = logged.filter((a) => a.type === 'payment_add');
  const entries = [...logged, ...derived.filter((d) =>
    d.type !== 'payment_add' ||
    !loggedPay.some((a) => !a.refId && a.amount === d.amount && Math.abs((a.at || 0) - d.at) < 120000),
  )].map((a) => (a.refId && recByRef[a.refId] ? { ...a, current: recByRef[a.refId] } : a))
    .sort((a, b) => (b.at || 0) - (a.at || 0));
  return { entries, meId: me.id };
}

// ---------- recovery codes ----------

export async function getRecoveryCode() {
  const { db, token, me, mess } = await sessionCtx();
  requireAdmin(me);
  const code = `${randFrom(HEX_CHARS, 4)}-${randFrom(HEX_CHARS, 4)}`;
  await updateDoc(doc(db, 'messes', mess.id, 'users', me.id), {
    recoveryCodeHash: await sha256Hex(code.toUpperCase()),
    tok: token,
  });
  return code;
}

export async function resetPasswordSelf(joinCode, username, recoveryCode, newPassword) {
  const db = getDb();
  const code = (joinCode || '').trim().toUpperCase();
  const cSnap = await getDoc(doc(db, 'joinCodes', code));
  if (!cSnap.exists()) throw new Error('ভুল মেস কোড');
  const messId = cSnap.data().messId;

  const u = await findUserByName(db, messId, username || '');
  if (!u) throw new Error('ব্যবহারকারী পাওয়া যায়নি');
  if (u.role !== 'admin')
    throw new Error('মেম্বারদের পাসওয়ার্ড অ্যাডমিন রিসেট করে দেবে');

  const rc = (recoveryCode || '').trim().toUpperCase();
  if (!u.recoveryCodeHash || u.recoveryCodeHash !== (await sha256Hex(rc)))
    throw new Error('ভুল রিকভারি কোড');
  if (!newPassword || newPassword.length < 4)
    throw new Error('পাসওয়ার্ড কমপক্ষে ৪ অক্ষরের হতে হবে');

  // পুরনো সেশন বাতিল: sessionValidAfter বসিয়ে দিলে sessionCtx()
  // পুরনো token গুলো reject করে — sessions collection query করা লাগে না
  // (rules-এ sessions list নিষেধ, তাই query পদ্ধতি কাজ করে না)।
  await updateDoc(doc(db, 'messes', messId, 'users', u.id), {
    passwordHash: await sha256Hex(newPassword),
    sessionValidAfter: Timestamp.now(),
  });
}

// ---------- pure helpers (UI) ----------

export const CATEGORIES = ['বাজার', 'ভাড়া', 'ইউটিলিটি', 'যাতায়াত', 'অন্যান্য'];

export const fmt = (n) =>
  '৳' + Number(n || 0).toLocaleString('bn-BD', { maximumFractionDigits: 0 });

export function settle(members) {
  const total = members.reduce((s, m) => s + Number(m.paid), 0);
  const share = members.length ? total / members.length : 0;
  const rows = members.map((m) => {
    const contributed = Number(m.paid) + Number(m.advance);
    return { ...m, contributed, share, balance: contributed - share };
  });
  const debtors = rows
    .filter((r) => r.balance < -0.5)
    .map((r) => ({ ...r, owe: -r.balance }))
    .sort((a, b) => b.owe - a.owe);
  const creditors = rows
    .filter((r) => r.balance > 0.5)
    .map((r) => ({ ...r, get: r.balance }))
    .sort((a, b) => b.get - a.get);
  const plan = [];
  let i = 0,
    j = 0;
  while (i < debtors.length && j < creditors.length) {
    const d = debtors[i],
      c = creditors[j];
    const amt = Math.min(d.owe, c.get);
    plan.push({ from: d.display_name, to: c.display_name, amount: Math.round(amt) });
    d.owe -= amt;
    c.get -= amt;
    if (d.owe < 0.5) i++;
    if (c.get < 0.5) j++;
  }
  return { rows, total, share, plan };
}
