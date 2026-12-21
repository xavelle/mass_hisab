import { useState, useEffect, useRef, Component, createContext, useContext } from 'react';
import { createPortal } from 'react-dom';
import * as api from './lib/api';
import * as lock from './lib/appLock';
import { STR, catLabel } from './lib/strings';

// YYYY-MM-DD → "১৪ অক্টোবর ২০২৬" / "14 Oct 2026"
function fmtDate(ds, lang = 'bn') {
  if (!ds || typeof ds !== 'string') return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ds);
  if (!m) return ds;
  const monthsBn = ['জানুয়ারি','ফেব্রুয়ারি','মার্চ','এপ্রিল','মে','জুন','জুলাই','আগস্ট','সেপ্টেম্বর','অক্টোবর','নভেম্বর','ডিসেম্বর'];
  const monthsEn = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const d = parseInt(m[3], 10), mo = parseInt(m[2], 10);
  if (lang === 'bn') {
    const bn = (n) => String(n).replace(/\d/g, (x) => '০১২৩৪৫৬৭৮৯'[x]);
    return `${bn(d)} ${monthsBn[mo - 1]} ${bn(m[1])}`;
  }
  return `${d} ${monthsEn[mo - 1]} ${m[1]}`;
}

/* ================= Language ================= */

const LangCtx = createContext(null);

function LangProvider({ children }) {
  const [lang, setLang] = useState(() => localStorage.getItem('mh_lang') || 'bn');
  const change = (l) => {
    setLang(l);
    localStorage.setItem('mh_lang', l);
  };
  const t = (k, vars) => {
    let s = (STR[lang] && STR[lang][k]) ?? STR.bn[k] ?? k;
    if (vars) for (const key of Object.keys(vars)) s = s.split(`{${key}}`).join(vars[key]);
    return s;
  };
  const fmt = (n) =>
    lang === 'en'
      ? '৳' + Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 0 })
      : api.fmt(n);
  return <LangCtx.Provider value={{ lang, setLang: change, t, fmt }}>{children}</LangCtx.Provider>;
}

function useLang() {
  return useContext(LangCtx);
}

function LangToggle() {
  const { lang, setLang } = useLang();
  return (
    <button className="ghost sm" onClick={() => setLang(lang === 'bn' ? 'en' : 'bn')}>
      🌐 {lang === 'bn' ? 'EN' : 'বাং'}
    </button>
  );
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      return true;
    } catch {
      return false;
    } finally {
      ta.remove();
    }
  }
}

const loadSession = () => {
  try { return JSON.parse(localStorage.getItem('mh_session')); }
  catch { return null; }
};

export default function App() {
  const [session, setSession] = useState(loadSession);
  const [checking, setChecking] = useState(!!loadSession());
  const [splash, setSplash] = useState(true);
  // অ্যাপ লক: সেশন থাকলে প্রতিবার খোলায় লক পাসওয়ার্ড; না থাকলে প্রথমে সেটআপ
  const [locked, setLocked] = useState(() => {
    const s0 = loadSession();
    return !!(s0 && lock.getLock(s0)?.hash);
  });
  const [needsSetup, setNeedsSetup] = useState(() => {
    const s0 = loadSession();
    return !!(s0 && !lock.getLock(s0)?.hash);
  });

  useEffect(() => {
    const t = setTimeout(() => setSplash(false), 2200);
    return () => clearTimeout(t);
  }, []);

  // ব্যাকগ্রাউন্ড থেকে ফিরলেও আবার লক (অ্যাপ আবার খোলার মতোই)
  useEffect(() => {
    let hiddenAt = 0;
    const onVis = () => {
      if (document.visibilityState === 'hidden') hiddenAt = Date.now();
      else if (hiddenAt && Date.now() - hiddenAt > 3000) {
        const s0 = loadSession();
        if (s0 && lock.getLock(s0)?.hash) setLocked(true);
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  useEffect(() => {
    if (!session) return;
    api.dashboard()
      .then(() => {
        // লক অবস্থা আবার যাচাই — সেশন থাকলে সেটআপ/লক স্ক্রিন নিশ্চিতভাবে আসবে
        const s0 = loadSession();
        if (s0) {
          const has = !!lock.getLock(s0)?.hash;
          setNeedsSetup(!has);
          setLocked(has);
        }
        setChecking(false);
      })
      .catch(() => {
        localStorage.removeItem('mh_session');
        localStorage.removeItem('mh_token');
        setSession(null);
        setLocked(false);
        setNeedsSetup(false);
        setChecking(false);
      });
  }, []);

  const done = (res) => {
    localStorage.setItem('mh_token', res.token);
    localStorage.setItem('mh_session', JSON.stringify(res));
    setSession(res);
    setLocked(false); // অ্যাকাউন্ট পাসওয়ার্ড দিয়েই ঢুকেছে
    setNeedsSetup(!lock.getLock(res)?.hash);
  };
  const out = () => {
    api.logout();
    localStorage.removeItem('mh_session');
    localStorage.removeItem('mh_token');
    setSession(null);
    setLocked(false);
    setNeedsSetup(false);
  };

  return (
    <LangProvider>
      {splash && <SplashScreen />}
      <SetupNotice />
      {checking ? (
        <div className="wrap"><p className="center"><CheckingText /></p></div>
      ) : !session ? (
        <ErrorBoundary key="auth"><AuthScreen onDone={done} /></ErrorBoundary>
      ) : needsSetup ? (
        <LockSetupScreen session={session} onDone={() => setNeedsSetup(false)} />
      ) : locked ? (
        <LockScreen session={session}
          onUnlock={() => setLocked(false)}
          onRecovered={(res) => { done(res); setNeedsSetup(true); }} />
      ) : (
        <ErrorBoundary key={session.token || 's'}>
          {session.user.role === 'admin'
            ? <AdminApp key={session.token} session={session} onLogout={out} />
            : <MemberApp key={session.token} session={session} onLogout={out} />}
        </ErrorBoundary>
      )}
    </LangProvider>
  );
}

/* ================= App lock (হালকা স্ক্রিন) ================= */

function LockShell({ session, children }) {
  const { t } = useLang();
  return (
    <div className="wrap lockwrap">
      <div className="lockcard">
        <div className="lockring"><span className="lockicon">🔒</span></div>
        <h2>{t('lockTitle')}</h2>
        <p className="dim">{t('lockHello', { name: session.user.display_name })}</p>
        {children}
        <p className="center"><LangToggle /></p>
      </div>
    </div>
  );
}

// 3x3 ডট প্যাটার্ন প্যাড — আঙুল/মাউস টেনে আঁকলেই ক্রম পাঠায়
function PatternPad({ onComplete, bad = false }) {
  const ref = useRef(null);
  const [seq, setSeq] = useState([]);
  const [pos, setPos] = useState(null);
  const drawing = useRef(false);
  const posOf = (i) => ({ x: 40 + (i % 3) * 80, y: 40 + Math.floor(i / 3) * 80 });
  const local = (e) => {
    const r = ref.current.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * 240, y: ((e.clientY - r.top) / r.height) * 240 };
  };
  const hit = (p, cur) => {
    for (let i = 0; i < 9; i++) {
      if (cur.includes(i)) continue;
      const c = posOf(i);
      if (Math.hypot(p.x - c.x, p.y - c.y) < 34) return i;
    }
    return -1;
  };
  const down = (e) => {
    e.preventDefault();
    ref.current.setPointerCapture?.(e.pointerId);
    drawing.current = true;
    const p = local(e); setPos(p);
    const i = hit(p, []);
    setSeq(i >= 0 ? [i] : []);
  };
  const move = (e) => {
    if (!drawing.current) return;
    const p = local(e); setPos(p);
    setSeq((cur) => {
      const i = hit(p, cur);
      return i >= 0 ? [...cur, i] : cur;
    });
  };
  const up = () => {
    if (!drawing.current) return;
    drawing.current = false; setPos(null);
    if (seq.length) onComplete(seq.join('-'));
    setTimeout(() => setSeq([]), 350);
  };
  const pts = seq.map((i) => posOf(i));
  const line = [...pts, ...(pos && pts.length ? [pos] : [])]
    .map((p) => `${p.x},${p.y}`).join(' ');
  return (
    <div ref={ref} className={`patternpad${bad ? ' bad' : ''}`}
      onPointerDown={down} onPointerMove={move}
      onPointerUp={up} onPointerCancel={up}>
      <svg viewBox="0 0 240 240">
        {pts.length > 0 && <polyline className="pline" points={line} />}
      </svg>
      {Array.from({ length: 9 }, (_, i) => {
        const c = posOf(i);
        return <span key={i} className={`pdot${seq.includes(i) ? ' on' : ''}`}
          style={{ left: `${(c.x / 240) * 100}%`, top: `${(c.y / 240) * 100}%` }} />;
      })}
    </div>
  );
}

// প্যাটার্ন সেট: দুইবার একই প্যাটার্ন আঁকলে সেভ হয়
function PatternSetter({ session, onDone }) {
  const { t } = useLang();
  const [first, setFirst] = useState(null);
  const [err, setErr] = useState('');
  const [bad, setBad] = useState(0);
  const draw = async (seq) => {
    setErr('');
    if (seq.split('-').length < 4) { setErr(t('lockPatternShort')); setBad((n) => n + 1); return; }
    if (!first) { setFirst(seq); return; }
    if (seq !== first) {
      setFirst(null); setErr(t('lockPatternMismatch')); setBad((n) => n + 1); return;
    }
    await lock.setPattern(session, seq);
    onDone();
  };
  return (<>
    <p className="hint">{first ? t('lockPatternAgain') : t('lockPatternDraw')}</p>
    <PatternPad key={bad} bad={bad > 0} onComplete={draw} />
    {err && <p className="err">{err}</p>}
  </>);
}

function LockSetupScreen({ session, onDone }) {
  const { t } = useLang();
  const [pin, setPin] = useState('');
  const [pin2, setPin2] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState('pin'); // pin -> pattern (ঐচ্ছিক)
  const go = async (e) => {
    e.preventDefault(); setErr('');
    if (pin.length < 4) { setErr(t('lockTooShort')); return; }
    if (pin !== pin2) { setErr(t('lockMismatch')); return; }
    setBusy(true);
    try {
      await lock.setPin(session, pin);
      setStage('pattern');
    } catch (e2) { setErr(e2.message); setBusy(false); }
  };
  return (
    <LockShell session={session}>
      {stage === 'pin' ? (<>
        <h3>{t('lockSetupTitle')}</h3>
        <p className="hint">{t('lockSetupHint')}</p>
        <form onSubmit={go}>
          <label>{t('lockPin')}<input type="password" value={pin} autoFocus
            onChange={(e) => setPin(e.target.value)} placeholder="••••" /></label>
          <label>{t('lockPinAgain')}<input type="password" value={pin2}
            onChange={(e) => setPin2(e.target.value)} placeholder="••••" /></label>
          {err && <p className="err">{err}</p>}
          <button className="lockbtn" disabled={busy}>{t('lockSetBtn')}</button>
        </form>
      </>) : (<>
        <h3>{t('lockPatternTitle')}</h3>
        <PatternSetter session={session} onDone={onDone} />
        <button className="ghost lockbtn2" onClick={onDone}>{t('lockSkip')}</button>
      </>)}
    </LockShell>
  );
}

function LockScreen({ session, onUnlock, onRecovered }) {
  const { t } = useLang();
  const [pin, setPin] = useState('');
  const [err, setErr] = useState('');
  const [shake, setShake] = useState(0);
  const [forgot, setForgot] = useState(false);
  const [acctPw, setAcctPw] = useState('');
  const [busy, setBusy] = useState(false);
  const hasPattern = lock.hasPattern(session);
  const [mode, setMode] = useState(hasPattern ? 'pattern' : 'pin');

  const fail = (msg) => { setErr(msg); setShake((n) => n + 1); };
  const go = async (e) => {
    e.preventDefault(); setErr('');
    if (await lock.verifyPin(session, pin)) onUnlock();
    else { setPin(''); fail(t('lockWrong')); }
  };
  const draw = async (seq) => {
    setErr('');
    if (seq.split('-').length < 4) { fail(t('lockPatternShort')); return; }
    if (await lock.verifyPattern(session, seq)) onUnlock();
    else fail(t('lockPatternWrong'));
  };
  const recover = async (e) => {
    e.preventDefault(); setErr(''); setBusy(true);
    try {
      const res = await api.login(session.mess.join_code, session.user.username, acctPw);
      lock.clearLock(session);
      onRecovered(res);
    } catch (e2) { fail(e2.message); }
    setBusy(false);
  };

  return (
    <LockShell session={session}>
      {!forgot ? (<>
        {mode === 'pattern' && hasPattern ? (<>
          <p className="hint">{t('lockPatternDraw')}</p>
          <div key={shake} className={shake ? 'lockshake' : ''}>
            <PatternPad bad={shake > 0} onComplete={draw} />
          </div>
          {err && <p className="err">{err}</p>}
          <button className="ghost lockbtn2" onClick={() => { setMode('pin'); setErr(''); }}>
            {t('lockUsePassword')}</button>
        </>) : (<>
          <p className="hint">{t('lockEnterHint')}</p>
          <form key={shake} className={shake ? 'lockshake' : ''} onSubmit={go}>
            <label>{t('lockPin')}<input type="password" value={pin} autoFocus
              onChange={(e) => setPin(e.target.value)} placeholder="••••" /></label>
            {err && <p className="err">{err}</p>}
            <button className="lockbtn">{t('lockUnlockBtn')}</button>
          </form>
          {hasPattern
            ? <button className="ghost lockbtn2" onClick={() => { setMode('pattern'); setErr(''); }}>
                {t('lockUsePattern')}</button>
            : <p className="hint">{t('lockPatternHint')}</p>}
        </>)}
        <p className="hint"><a href="#" onClick={(e) => { e.preventDefault(); setForgot(true); setErr(''); }}>
          {t('lockForgot')}</a></p>
      </>) : (<>
        <p className="hint">{t('lockForgotHint')}</p>
        <form onSubmit={recover}>
          <label>{t('lockAccountPw')}<input type="password" value={acctPw} autoFocus
            onChange={(e) => setAcctPw(e.target.value)} placeholder="••••••" /></label>
          {err && <p className="err">{err}</p>}
          <button className="lockbtn" disabled={busy}>{busy ? t('loading') : t('lockRecoverBtn')}</button>
        </form>
        <p className="hint"><a href="#" onClick={(e) => { e.preventDefault(); setForgot(false); setErr(''); }}>
          {t('lockBack')}</a></p>
      </>)}
    </LockShell>
  );
}

// হেডার থেকে লক সেটিংস: পাসওয়ার্ড বদল + প্যাটার্ন সেট/বদল/বন্ধ
function LockSettingsDialog({ session, onClose }) {
  const { t } = useLang();
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');
  const [next2, setNext2] = useState('');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [hasPattern, setHasPattern] = useState(() => lock.hasPattern(session));
  const [settingPattern, setSettingPattern] = useState(false);
  const change = async (e) => {
    e.preventDefault(); setErr(''); setMsg('');
    if (!(await lock.verifyPin(session, cur))) { setErr(t('lockWrong')); return; }
    if (next.length < 4) { setErr(t('lockTooShort')); return; }
    if (next !== next2) { setErr(t('lockMismatch')); return; }
    await lock.setPin(session, next);
    setCur(''); setNext(''); setNext2('');
    setMsg(t('lockChanged'));
  };
  return (
    <Modal onClose={onClose}>
      <h3>{t('lockSettingsTitle')}</h3>
      <form onSubmit={change}>
        <label>{t('lockCurrent')}<input type="password" value={cur}
          onChange={(e) => setCur(e.target.value)} /></label>
        <label>{t('lockNew')}<input type="password" value={next}
          onChange={(e) => setNext(e.target.value)} /></label>
        <label>{t('lockPinAgain')}<input type="password" value={next2}
          onChange={(e) => setNext2(e.target.value)} /></label>
        {err && <p className="err">{err}</p>}
        {msg && <p className="msg">{msg}</p>}
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose}>{t('cancel')}</button>
          <button>{t('lockChangeBtn')}</button>
        </div>
      </form>
      <hr />
      <h3>{t('lockPatternTitle')}</h3>
      {settingPattern ? (<>
        <PatternSetter session={session} onDone={() => {
          setSettingPattern(false); setHasPattern(true); setMsg(t('lockPatternSet'));
        }} />
        <button className="ghost lockbtn2" onClick={() => setSettingPattern(false)}>
          {t('cancel')}</button>
      </>) : (<>
        {hasPattern && <p className="hint">{t('lockPatternOn')}</p>}
        <button className="ghost lockbtn2" onClick={() => { setErr(''); setMsg(''); setSettingPattern(true); }}>
          {t('lockPatternSetBtn')}</button>
        {hasPattern && (
          <button className="ghost lockbtn2" onClick={() => {
            lock.removePattern(session); setHasPattern(false);
          }}>{t('lockPatternOffBtn')}</button>)}
      </>)}
    </Modal>
  );
}

function CheckingText() {
  const { t } = useLang();
  return <>{t('loading')}</>;
}

// Splash screen — app open-এর সময় লোগো animation (২.২ সেকেন্ড)
function SplashScreen() {
  return (
    <div className="splash">
      <div className="splash-logo-wrap">
        <div className="splash-ring"></div>
        <img className="splash-logo" src="./logo.jpg" alt="MassBook" />
        <span className="splash-coin c1">🪙</span>
        <span className="splash-coin c2">✨</span>
        <span className="splash-coin c3">🪙</span>
      </div>
      <div className="splash-name">MassBook</div>
      <div className="splash-tag">মেসের হিসাব, সহজে</div>
      <div className="splash-dots"><span></span><span></span><span></span></div>
    </div>
  );
}

// কোনো render error হলে সাদা blank পেজের বদলে কারণ + রিফ্রেশ বাটন দেখাবে।
class ErrorBoundary extends Component {
  static contextType = LangCtx;
  constructor(p) { super(p); this.state = { err: null, stack: '' }; }
  static getDerivedStateFromError(e) { return { err: e }; }
  componentDidCatch(e, info) {
    console.error(e);
    this.setState({ stack: String((e && e.stack) || '') + '\n---\n' + String((info && info.componentStack) || '') });
  }
  render() {
    const ctx = this.context || {};
    const t = ctx.t || ((k) => k);
    if (this.state.err) {
      return (
        <div className="wrap"><div className="card">
          <h3>{t('crashTitle')}</h3>
          <p className="dim">{String((this.state.err && this.state.err.message) || this.state.err)}</p>
          <button onClick={() => window.location.reload()}>{t('refresh')}</button>
          {this.state.stack && (
            <details><summary className="dim">{t('techDetails')}</summary>
              <pre className="dim" style={{ fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                {this.state.stack.slice(0, 1500)}
              </pre></details>
          )}
        </div></div>
      );
    }
    return this.props.children;
  }
}

// Firebase config না থাকলে বন্ধুত্বপূর্ণ নোটিশ — app crash করবে না।
function SetupNotice() {
  const { t } = useLang();
  if (api.isConfigured()) return null;
  return <p className="notice">{t('setupNotice')}</p>;
}

/* ================= Dialogs ================= */

function Modal({ children, onClose }) {
  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog" onClick={(e) => e.stopPropagation()}>
        {children}
      </div>
    </div>
  );
}

function ConfirmDialog({ message, okLabel, onOk, onCancel }) {
  const { t } = useLang();
  return (
    <Modal onClose={onCancel}>
      <p className="dlgmsg">{message}</p>
      <div className="btnrow">
        <button className="no" onClick={onOk}>{okLabel || t('yes')}</button>
        <button className="ghost" onClick={onCancel}>{t('cancel')}</button>
      </div>
    </Modal>
  );
}

function PromptDialog({ message, placeholder, okLabel, onOk, onCancel }) {
  const { t } = useLang();
  const [val, setVal] = useState('');
  const go = () => { if (val) onOk(val); };
  return (
    <Modal onClose={onCancel}>
      <p className="dlgmsg">{message}</p>
      <input type="password" value={val} onChange={(e) => setVal(e.target.value)}
        placeholder={placeholder} autoFocus
        onKeyDown={(e) => { if (e.key === 'Enter') go(); }} />
      <div className="btnrow">
        <button onClick={go}>{okLabel || t('save')}</button>
        <button className="ghost" onClick={onCancel}>{t('cancel')}</button>
      </div>
    </Modal>
  );
}

function TextPromptDialog({ message, placeholder, okLabel, onOk, onCancel, initial = '' }) {
  const { t } = useLang();
  const [val, setVal] = useState(initial);
  const go = () => onOk(val.trim());
  return (
    <Modal onClose={onCancel}>
      <p className="dlgmsg">{message}</p>
      <input type="tel" value={val} onChange={(e) => setVal(e.target.value)}
        placeholder={placeholder} autoFocus
        onKeyDown={(e) => { if (e.key === 'Enter') go(); }} />
      <div className="btnrow">
        <button onClick={go}>{okLabel || t('save')}</button>
        <button className="ghost" onClick={onCancel}>{t('cancel')}</button>
      </div>
    </Modal>
  );
}

/* ================= Auth ================= */

function AuthScreen({ onDone }) {
  const { t } = useLang();
  const [tab, setTab] = useState('login');
  return (
    <div className="wrap">
      <div className="hero">
        <div className="coin">৳</div>
        <h1 className="logo">{t('appName')}</h1>
        <p className="sub">{t('tagline')}</p>
      </div>
      <div className="tabs">
        <button className={tab === 'login' ? 'on' : ''} onClick={() => setTab('login')}>{t('login')}</button>
        <button className={tab === 'signup' ? 'on' : ''} onClick={() => setTab('signup')}>{t('signup')}</button>
      </div>
      {tab === 'login' ? <LoginForm onDone={onDone} /> : <SignupForm onDone={onDone} />}
      <p className="foot">{t('onlineSafe')}</p>
      <p className="center dim" style={{ fontSize: '.82rem', marginTop: 4 }}>{t('aboutDev')}</p>
      <p className="center"><LangToggle /></p>
    </div>
  );
}

function LoginForm({ onDone }) {
  const { t } = useLang();
  const [forgot, setForgot] = useState(false);
  const [code, setCode] = useState('');
  const [user, setUser] = useState('');
  const [pass, setPass] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [fid, setFid] = useState('');
  const [found, setFound] = useState(null);
  const [findErr, setFindErr] = useState('');
  const [finding, setFinding] = useState(false);
  const [picked, setPicked] = useState('');
  const go = async (e) => {
    e.preventDefault();
    setErr(''); setBusy(true);
    try { onDone(await api.login(code, user, pass)); }
    catch (e2) { setErr(e2.message); }
    setBusy(false);
  };
  const find = async () => {
    setFindErr(''); setFound(null); setPicked(''); setFinding(true);
    try {
      const r = await api.findMyMesses(fid);
      setFound(r);
      if (!r.length) setFindErr(t('noMessFound'));
    } catch (e2) { setFindErr(e2.message); }
    setFinding(false);
  };
  const pick = (m) => {
    setCode(m.join_code);
    if (m.username) setUser(m.username);
    setPicked(m.mess_name);
  };
  if (forgot) return <ForgotForm onBack={() => setForgot(false)} />;
  return (
    <form className="card" onSubmit={go}>
      {picked && <p className="msg">🏠 {picked} — {t('codeFilled')}</p>}
      <label>{t('messCode')}<input value={code} onChange={(e) => setCode(e.target.value)}
        placeholder={t('messCodePh')} autoCapitalize="characters" /></label>
      <label>{t('usernameOrPhone')}<input value={user} onChange={(e) => setUser(e.target.value)}
        placeholder={t('yourUsername')} /></label>
      <label>{t('password')}<input type="password" value={pass}
        onChange={(e) => setPass(e.target.value)} placeholder="••••••" /></label>
      {err && <p className="err">{err}</p>}
      <button disabled={busy}>{busy ? t('loggingIn') : t('login')}</button>
      <p className="hint">{t('messCodeHint')}</p>
      <div className="findmess">
        <p className="hint">{t('findMessHint')}</p>
        <div className="btnrow">
          <input value={fid} onChange={(e) => setFid(e.target.value)}
            placeholder={t('usernameOrPhone')} style={{ flex: 1 }} />
          <button type="button" className="ghost" disabled={finding || !fid.trim()}
            onClick={find}>{finding ? t('finding') : t('findMessBtn')}</button>
        </div>
        {findErr && <p className="err">{findErr}</p>}
        {found && found.length > 0 && (<>
          <p className="hint">{t('messFoundPick')}</p>
          {found.map((m, i) => (
            <button type="button" className="ghost" key={i}
              style={{ display: 'block', width: '100%', marginTop: 6, textAlign: 'left' }}
              onClick={() => pick(m)}>
              🏠 <b>{m.mess_name}</b> · {t('messCodeLabel')} <b>{m.join_code}</b>
              {m.username ? ` · ${m.username}` : ''}
            </button>
          ))}
        </>)}
      </div>
      <p className="hint"><a href="#" onClick={(e) => { e.preventDefault(); setForgot(true); }}>
        {t('forgotPw')}</a> {t('forgotHint')}</p>
    </form>
  );
}

function ForgotForm({ onBack }) {
  const { t } = useLang();
  const [code, setCode] = useState('');
  const [user, setUser] = useState('');
  const [rc, setRc] = useState('');
  const [np, setNp] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const go = async (e) => {
    e.preventDefault(); setMsg(''); setBusy(true);
    try {
      await api.resetPasswordSelf(code, user, rc, np);
      setMsg(t('pwChangedLogin'));
    } catch (e2) { setMsg(t('errPrefix') + e2.message); }
    setBusy(false);
  };
  return (
    <form className="card" onSubmit={go}>
      <h3>{t('resetPw')}</h3>
      <p className="hint">{t('onlyAdminRecovery')}</p>
      <label>{t('messCode')}<input value={code} onChange={(e) => setCode(e.target.value)}
        autoCapitalize="characters" required /></label>
      <label>{t('username')}<input value={user} onChange={(e) => setUser(e.target.value)} required /></label>
      <label>{t('recoveryCode')}<input value={rc} onChange={(e) => setRc(e.target.value)}
        placeholder={t('recoveryCodePh')} autoCapitalize="characters" required /></label>
      <label>{t('newPassword')}<input type="password" value={np}
        onChange={(e) => setNp(e.target.value)} required /></label>
      <button disabled={busy}>{busy ? t('changing') : t('changePw')}</button>
      {msg && <p className="msg">{msg}</p>}
      <p className="hint"><a href="#" onClick={(e) => { e.preventDefault(); onBack(); }}>{t('backToLogin')}</a></p>
    </form>
  );
}

function SignupForm({ onDone }) {
  const { t } = useLang();
  const [mess, setMess] = useState('');
  const [name, setName] = useState('');
  const [user, setUser] = useState('');
  const [pass, setPass] = useState('');
  const [phone, setPhone] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(null);
  const go = async (e) => {
    e.preventDefault();
    setErr(''); setBusy(true);
    try {
      const res = await api.signupAdmin(
        { messName: mess, username: user, password: pass, displayName: name, phone });
      localStorage.setItem('mh_token', res.token);
      const code = await api.getRecoveryCode();
      setPending({ res, code });
    } catch (e2) { setErr(e2.message); }
    setBusy(false);
  };
  if (pending) {
    return (
      <div className="card">
        <h3>{t('saveRecovery')}</h3>
        <p className="dim">{t('recoverySaveHint')}</p>
        <p className="bigcode">{pending.code}</p>
        <button onClick={() => onDone(pending.res)}>{t('savedGoIn')}</button>
      </div>
    );
  }
  return (
    <form className="card" onSubmit={go}>
      <label>{t('messName')}<input value={mess} onChange={(e) => setMess(e.target.value)}
        placeholder={t('messNamePh')} /></label>
      <label>{t('yourName')}<input value={name} onChange={(e) => setName(e.target.value)}
        placeholder={t('adminNamePh')} /></label>
      <label>{t('phone')}<input type="tel" value={phone} onChange={(e) => setPhone(e.target.value)}
        placeholder={t('phonePh')} /></label>
      <label>{t('username')}<input value={user} onChange={(e) => setUser(e.target.value)}
        placeholder={t('min3')} /></label>
      <label>{t('password')}<input type="password" value={pass}
        onChange={(e) => setPass(e.target.value)} placeholder={t('min4')} /></label>
      {err && <p className="err">{err}</p>}
      <button disabled={busy}>{busy ? t('creating') : t('createMess')}</button>
      <p className="hint">{t('youWillBeAdmin')}</p>
    </form>
  );
}

/* ================= Shared bits ================= */


/* ================= আইটেম ধরে বাজার / নোটিফিকেশন / হিস্ট্রি ================= */

const emptyItem = () => ({ name: '', qty: '', unit: 'কেজি', price: '' });

// আইটেম লাইন: নাম + পরিমাণ + একক + দাম, যোগ/বাদ, অটো মোট
function ItemRows({ items, setItems }) {
  const { t, fmt } = useLang();
  const upd = (i, k, v) => setItems(items.map((it, j) => (j === i ? { ...it, [k]: v } : it)));
  const total = items.reduce((x, it) => x + (Number(it.price) || 0), 0);
  return (
    <div className="itemrows">
      {items.map((it, i) => (
        <div className="itemrow" key={i}>
          <input className="item-name" value={it.name} placeholder={t('itemNamePh')}
            onChange={(e) => upd(i, 'name', e.target.value)} />
          <input className="item-qty" type="number" min="0" step="any" value={it.qty}
            placeholder={t('itemQty')} onChange={(e) => upd(i, 'qty', e.target.value)} />
          <select className="item-unit" value={it.unit}
            onChange={(e) => upd(i, 'unit', e.target.value)}>
            {api.ITEM_UNITS.map((u) => <option key={u} value={u}>{u}</option>)}
          </select>
          <input className="item-price" type="number" min="1" step="any" value={it.price}
            placeholder={t('itemPrice')} onChange={(e) => upd(i, 'price', e.target.value)} />
          <button type="button" className="ghost sm iconbtn item-del"
            onClick={() => setItems(items.length > 1 ? items.filter((_, j) => j !== i) : [emptyItem()])}>✕</button>
        </div>
      ))}
      <div className="btnrow itemrow-foot">
        <button type="button" className="ghost sm"
          onClick={() => setItems([...items, emptyItem()])}>{t('addItem')}</button>
        <b>{t('itemsTotal')}: {fmt(total)}</b>
      </div>
    </div>
  );
}

// খরচের আইটেম তালিকা দেখানো
function ItemsView({ items }) {
  const { fmt } = useLang();
  if (!Array.isArray(items) || !items.length) return null;
  return (
    <div className="exp-items">
      {items.map((it, i) => (
        <div key={i}>• {it.name}{it.qty ? ` ${it.qty} ${it.unit || ''}` : ''} — {fmt(it.price)}</div>
      ))}
    </div>
  );
}

const ACT_ICON = {
  expense_add: '🧾', expense_edit: '✏️', expense_delete: '🗑️',
  expense_approve: '✅', expense_reject: '❌',
  advance_add: '💵', advance_edit: '✏️', advance_delete: '🗑️',
  payment_add: '💰', payment_delete: '🗑️',
  mess_rename: '🏠', period_title: '✏️', period_note: '📝', period_close: '📦',
  member_add: '👤', member_role: '👑', member_active: '👤',
  member_phone: '📞', member_pw: '🔑',
};

function ActivityLine({ a }) {
  const { t, lang, fmt } = useLang();
  const label = t(`act_${a.type}`, { by: a.by || '?' });
  const when = a.at ? new Date(a.at) : null;
  const timeStr = when
    ? when.toLocaleTimeString(lang === 'en' ? 'en-US' : 'bn-BD', { hour: 'numeric', minute: '2-digit' })
    : '';
  return (
    <div className="act-main">
      <div>{ACT_ICON[a.type] || '•'} <b>{label}</b>
        {a.amount != null && <> · <b>{fmt(a.amount)}</b></>}
        {a.category && <> · {catLabel(a.category, lang)}</>}
        {a.target && a.target !== a.by && <> · {a.target}</>}
        {a.detail && a.type !== 'payment_add' && a.type !== 'payment_delete'
          && a.detail !== 'split' && <> — {a.detail}</>}
      </div>
      {when && <small className="dim">{fmtDate(when.toISOString().slice(0, 10), lang)} · {timeStr}</small>}
    </div>
  );
}


// হিস্ট্রি/নোটিফিকেশন এন্ট্রিতে চাপ দিলে বড় বিস্তারিত:
// কে যোগ করেছে, কে অনুমোদন/বাতিল করেছে, কী এডিট হয়েছে (আগে → পরে),
// আইটেম তালিকা, সময় — সব পরিষ্কার। পুরনো এন্ট্রিতে আগের মান না থাকলে
// সৎভাবে লিখে এখনকার রেকর্ড দেখায়।
function ActivityDetail({ a, entries }) {
  const { t, lang, fmt } = useLang();
  const related = a.refId
    ? (entries || []).filter((x) => x.refId === a.refId).slice().sort((x, y) => (x.at || 0) - (y.at || 0))
    : [];
  const cur = a.current || null;
  const snap = a.after || a.before || cur || {};
  const whenStr = (ms) => {
    if (!ms) return '';
    const d = new Date(ms);
    return `${fmtDate(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`, lang)} · ${d.toLocaleTimeString(lang === 'en' ? 'en-US' : 'bn-BD', { hour: 'numeric', minute: '2-digit' })}`;
  };
  const isExpense = a.type.startsWith('expense_');
  const addEntry = related.find((x) => x.type === 'expense_add');
  const approveEntry = related.find((x) => x.type === 'expense_approve');
  const rejectEntry = related.find((x) => x.type === 'expense_reject');
  const addedBy = (addEntry && addEntry.by) || snap.submittedByName
    || (a.type === 'expense_add' ? a.by : null) || a.target || null;
  let approvedBy = (approveEntry && approveEntry.by) || null;
  let rejectedBy = (rejectEntry && rejectEntry.by) || null;
  if (!approvedBy && !rejectedBy && cur && cur.reviewedByName) {
    if (cur.status === 'approved') approvedBy = cur.reviewedByName;
    if (cur.status === 'rejected') rejectedBy = cur.reviewedByName;
  }
  const val = (k, v) => {
    if (v == null || v === '') return t('actEmpty');
    if (k === 'amount') return fmt(v);
    if (k === 'category') return catLabel(v, lang);
    if (k === 'source') return v === 'fund' ? t('actFundMoney') : t('actOwnMoney');
    if (k === 'expenseDate' || k === 'paymentDate') return fmtDate(v, lang);
    if (k === 'status') return v === 'approved' ? t('actStApproved') : v === 'rejected' ? t('actStRejected') : t('actStPending');
    if (k === 'kind') return v === 'in' ? t('actPayIn') : t('actPayOut');
    if (k === 'active') return v ? t('actYes') : t('actNo');
    if (k === 'items') return Array.isArray(v) && v.length
      ? v.map((it) => `${it.name} ${it.qty || ''} ${it.unit || ''} — ${fmt(it.price)}`).join(' · ')
      : t('actEmpty');
    if (k === 'splits') return Array.isArray(v) && v.length
      ? v.map((x) => `${x.name} ${fmt(x.amount)}`).join(' · ') : t('actEmpty');
    return String(v);
  };
  const FIELD_LABEL = {
    amount: 'actAmount', category: 'actCategory', note: 'actNote', source: 'actSource',
    expenseDate: 'actExpenseDate', status: 'actStatus', items: 'actItems',
    memberName: 'actMember', name: 'actName', title: 'actTitle', role: 'actRole',
    active: 'actActive', kind: 'actPayKind', paymentDate: 'actPayDate',
    reviewNote: 'actReviewNote', splits: 'actSplits', submittedByName: 'actWhoseExpense',
    reviewedByName: 'actApprovedBy',
  };
  const FIELDS = Object.keys(FIELD_LABEL);
  const hasBefore = !!a.before;
  const hasAfter = !!a.after;
  const changed = hasBefore && hasAfter
    ? FIELDS.filter((k) => JSON.stringify(a.before[k] ?? null) !== JSON.stringify(a.after[k] ?? null))
    : [];
  const isEdit = /_edit$/.test(a.type) || ['mess_rename', 'period_title', 'period_note', 'member_role', 'member_active'].includes(a.type);
  const rows = [];
  rows.push([t('actWho'), a.by || '?']);
  if (a.at) rows.push([t('actWhen'), whenStr(a.at)]);
  if (isExpense && addedBy) rows.push([t('actAddedBy'), addedBy]);
  if (isExpense) {
    if (approvedBy) rows.push([t('actApprovedBy'), approvedBy]);
    else if (rejectedBy) rows.push([t('actRejectedBy'), rejectedBy]);
    else if (cur && cur.status === 'pending') rows.push([t('actApprovedBy'), t('actNotApprovedYet')]);
    else if (!cur) rows.push([t('actApprovedBy'), t('actUnknown')]);
  }
  if (!isExpense && a.target && a.target !== a.by) rows.push([t('actMember'), a.target]);
  const snapRows = (obj) => FIELDS
    .filter((k) => obj && obj[k] != null && obj[k] !== '' && !(Array.isArray(obj[k]) && !obj[k].length))
    .map((k) => [t(FIELD_LABEL[k]), val(k, obj[k])]);
  return (
    <div className="act-detail">
      <div className="act-detail-title">{ACT_ICON[a.type] || '•'} {t(`act_${a.type}`, { by: a.by || '?' })}</div>
      {rows.map(([k, v], i) => (
        <div className="act-drow" key={i}><span>{k}</span><b>{v}</b></div>
      ))}
      {changed.length > 0 && (<>
        <h5>{t('actChanged')}</h5>
        {changed.map((k) => (
          <div className="act-diff" key={k}>
            <span className="act-diff-label">{t(FIELD_LABEL[k])}</span>
            <span className="act-before">{t('actBefore')}: {val(k, a.before[k])}</span>
            <span className="act-arrow">➜</span>
            <span className="act-after">{t('actAfter')}: {val(k, a.after[k])}</span>
          </div>
        ))}
      </>)}
      {hasBefore && hasAfter && !changed.length && isEdit && <p className="dim">{t('actNoChange')}</p>}
      {isEdit && !hasBefore && <p className="act-honest">{t('actOldNoBefore')}</p>}
      {(hasAfter || hasBefore) && snapRows(snap).length > 0 && (<>
        <h5>{hasAfter ? t('actAfter') : t('actBefore')}</h5>
        {snapRows(snap).map(([k, v], i) => (
          <div className="act-drow" key={i}><span>{k}</span><b>{v}</b></div>
        ))}
      </>)}
      {!hasAfter && !hasBefore && cur && (<>
        <h5>{t('actCurrentRec')}</h5>
        {snapRows(cur).map(([k, v], i) => (
          <div className="act-drow" key={i}><span>{k}</span><b>{v}</b></div>
        ))}
      </>)}
      {!cur && a.refId && (a.type.endsWith('_delete') || a.type === 'expense_reject') && (
        <p className="dim">{t('actDeletedRec')}</p>
      )}
      {related.length > 1 && (<>
        <h5>{t('actTimeline')}</h5>
        {related.map((x) => (
          <div className={`act-tline${x.id === a.id ? ' cur' : ''}`} key={x.id}>
            <span>{ACT_ICON[x.type] || '•'} {t(`act_${x.type}`, { by: x.by || '?' })}</span>
            <small>{whenStr(x.at)}</small>
          </div>
        ))}
      </>)}
    </div>
  );
}

// চাপ দিলে বড় হয়ে বিস্তারিত খোলে এমন রো (হিস্ট্রি + নোটিফিকেশন দুই জায়গায়)
function ActivityRow({ a, entries, unread }) {
  const { t } = useLang();
  const [open, setOpen] = useState(false);
  return (
    <div className={`actrow-wrap${unread ? ' unread' : ''}`}>
      <button type="button" className="actrow-btn" aria-expanded={open}
        title={t('actTapDetail')} onClick={() => setOpen(!open)}>
        <ActivityLine a={a} />
        {unread && <span className="unreaddot" />}
        <span className={`act-chev${open ? ' open' : ''}`}>▾</span>
      </button>
      {open && <ActivityDetail a={a} entries={entries} />}
    </div>
  );
}

// নোটিফিকেশন ঘণ্টা: গোল বাটন + লাল ব্যাজ, প্যানেলে তালিকা
function NotificationBell({ session, reloadKey }) {
  const { t } = useLang();
  const [entries, setEntries] = useState([]);
  const [meId, setMeId] = useState(session.user.id);
  const [open, setOpen] = useState(false);
  const seenKey = `mh_notif_seen_${session.user.id}`;
  const [seen, setSeen] = useState(() => Number(localStorage.getItem(seenKey)) || 0);
  const load = () => api.activityLog()
    .then((r) => { setEntries(r.entries || []); setMeId(r.meId); })
    .catch(() => {});
  useEffect(() => { load(); }, [reloadKey]);
  useEffect(() => {
    const iv = setInterval(load, 30000);
    const onVis = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { clearInterval(iv); document.removeEventListener('visibilitychange', onVis); };
  }, []);
  const unread = entries.filter((a) => a.byId !== meId && (a.at || 0) > seen).length;
  const markAll = () => {
    const now = Date.now();
    localStorage.setItem(seenKey, String(now));
    setSeen(now);
  };
  return (<>
    <button className="bellbtn" aria-label={t('notifTitle')}
      onClick={() => { setOpen(true); load(); }}>
      <svg viewBox="0 0 24 24" width="24" height="24" fill="none" aria-hidden="true">
        <path d="M6 16v-5a6 6 0 1 1 12 0v5l1.5 3h-15L6 16Z" fill="#fff" />
        <circle cx="12" cy="20.5" r="1.8" fill="#fff" />
      </svg>
      {unread > 0 && <span className="bellbadge">{unread > 99 ? '99+' : unread}</span>}
    </button>
    {open && createPortal(
      // হেডারের বাইরে (body-তে) রেন্ডার — হেডারের overflow/transform প্যানেল কেটে দিত
      // আর সাদা লেখা হালকা পেছনে পড়া যেত না; মেনু শিটের মতো পুরো ওভারলে শিট।
      <div className="notif-backdrop" onClick={() => setOpen(false)}>
        <div className="notif-sheet" role="dialog" aria-label={t('notifTitle')}
          onClick={(e) => e.stopPropagation()}>
          <div className="notif-head">
            <h3>🔔 {t('notifTitle')}</h3>
            <button className="ghost sm notif-close" aria-label={t('cancel')}
              onClick={() => setOpen(false)}>✕</button>
          </div>
          {!entries.length && <p className="dim">{t('notifEmpty')}</p>}
          <div className="actlist notif-list">
            {entries.slice(0, 50).map((a) => (
              <ActivityRow key={a.id} a={a} entries={entries}
                unread={a.byId !== meId && (a.at || 0) > seen} />
            ))}
          </div>
          <div className="btnrow notif-foot">
            <button className="ghost sm" onClick={markAll}>{t('markAllRead')}</button>
            <button className="ghost sm" onClick={() => setOpen(false)}>{t('cancel')}</button>
          </div>
        </div>
      </div>,
      document.body,
    )}
  </>);
}

// হিস্ট্রি: তারিখ রেঞ্জ + দিন ধরে তালিকা, সবাই দেখতে পায়
function HistoryDialog({ onClose }) {
  const { t, lang } = useLang();
  const [entries, setEntries] = useState(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  useEffect(() => {
    api.activityLog().then((r) => setEntries(r.entries || [])).catch(() => setEntries([]));
  }, []);
  const shown = (entries || []).filter((a) => {
    if (!a.at) return false;
    const d = new Date(a.at);
    const ds = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (from && ds < from) return false;
    if (to && ds > to) return false;
    return true;
  });
  let lastDay = '';
  return (
    <Modal onClose={onClose}>
      <h3>🕘 {t('historyTitle')}</h3>
      <div className="datefilter">
        <label>{t('fromDate')}<input type="date" value={from} max={to || undefined}
          onChange={(e) => setFrom(e.target.value)} /></label>
        <label>{t('toDate')}<input type="date" value={to} min={from || undefined}
          onChange={(e) => setTo(e.target.value)} /></label>
        {(from || to) && (
          <button type="button" className="ghost sm datefilter-clear"
            onClick={() => { setFrom(''); setTo(''); }}>{t('showAllDates')}</button>
        )}
      </div>
      {entries === null ? <p className="dim">{t('loading')}</p>
        : !shown.length ? <p className="dim">{t('historyEmpty')}</p> : (
        <div className="actlist">
          {shown.slice(0, 300).map((a) => {
            const d = new Date(a.at);
            const ds = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            const head = ds !== lastDay ? ds : null;
            lastDay = ds;
            return (<div key={a.id}>
              {head && <h4 className="actday">{fmtDate(head, lang)}</h4>}
              <ActivityRow a={a} entries={entries} />
            </div>);
          })}
        </div>
      )}
      <div className="btnrow" style={{ marginTop: 10 }}>
        <button className="ghost sm" onClick={onClose}>{t('cancel')}</button>
      </div>
    </Modal>
  );
}

function Header({ session, onLogout, onRefresh, onTitleSaved, reloadKey }) {
  const { t, lang } = useLang();
  const [name, setName] = useState(session.mess.name);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(session.mess.name);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [lockDlg, setLockDlg] = useState(false);
  const [histDlg, setHistDlg] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  // শিরোনাম এডিট: চলমান পিরিয়ড + কাস্টম শিরোনামের খসড়া
  const [titleDlg, setTitleDlg] = useState(false);
  const [titlePeriod, setTitlePeriod] = useState(null);
  const [titleDraft, setTitleDraft] = useState('');
  const [titleBusy, setTitleBusy] = useState(false);
  const [titleErr, setTitleErr] = useState('');
  const openTitleDlg = async () => {
    setTitleErr(''); setTitlePeriod(null); setTitleDraft(''); setTitleDlg(true);
    try {
      const p = await api.openPeriod();
      setTitlePeriod(p);
      setTitleDraft((p && p.customTitle) || '');
    } catch (e) { setTitleErr(e.message); }
  };
  const saveTitle = async (value) => {
    if (!titlePeriod) return;
    setTitleBusy(true); setTitleErr('');
    try {
      const saved = await api.setPeriodTitle(titlePeriod.id, value);
      setTitlePeriod((p) => (p ? { ...p, customTitle: saved } : p));
      setTitleDlg(false);
      // সাথে সাথে UI-তে নতুন শিরোনাম, তারপর সার্ভার থেকে ফোর্স রিফ্রেশ
      if (onTitleSaved) onTitleSaved(saved);
      if (onRefresh) onRefresh();
    } catch (e) { setTitleErr(e.message); }
    setTitleBusy(false);
  };
  const isAdmin = session.user.role === 'admin';
  const saveName = async () => {
    setBusy(true); setErr('');
    try {
      const saved = await api.renameMess(draft);
      setName(saved);
      try {
        const s2 = JSON.parse(localStorage.getItem('mh_session'));
        if (s2 && s2.mess) { s2.mess.name = saved; localStorage.setItem('mh_session', JSON.stringify(s2)); }
      } catch { /* session cache আপডেট না হলেও নাম সার্ভারে সংরক্ষিত */ }
      setEditing(false);
      if (onRefresh) onRefresh();
    } catch (e) { setErr(e.message); }
    setBusy(false);
  };
  return (
    <>
    <header className="topbar">
      <div>
        <div className="mtitle">{name}</div>
        <div className="mcode">{t('messCodeLabel')} <b>{session.mess.join_code}</b> · {session.user.display_name}</div>
      </div>
      <div className="headmenu-wrap headbtns">
        <NotificationBell session={session} reloadKey={reloadKey} />
        <button className="ghost headmenu-btn" aria-label="Menu" aria-expanded={menuOpen}
          onClick={() => setMenuOpen((v) => !v)}>☰</button>
      </div>
    </header>
    {menuOpen && (
      <>
        <div className="headmenu-backdrop" onClick={() => setMenuOpen(false)} />
        <div className="headmenu" role="menu">
          <button className="headmenu-item headmenu-close" onClick={() => setMenuOpen(false)}>✕ {t('cancel')}</button>
          {isAdmin && <button className="headmenu-item" onClick={() => { setMenuOpen(false); setDraft(name); setErr(''); setEditing(true); }}>{t('editMessName')}</button>}
          {isAdmin && <button className="headmenu-item" onClick={() => { setMenuOpen(false); openTitleDlg(); }}>{t('editPeriodTitle')}</button>}
          <button className="headmenu-item" onClick={() => { setMenuOpen(false); setHistDlg(true); }}>{t('historyBtn')}</button>
          {onRefresh && <button className="headmenu-item" onClick={() => { setMenuOpen(false); onRefresh(); }}>{t('refreshBtn')}</button>}
          <button className="headmenu-item" onClick={() => { setMenuOpen(false); setLockDlg(true); }}>{t('lockSettings')}</button>
          <div className="headmenu-item headmenu-lang" onClick={() => setMenuOpen(false)}><LangToggle /></div>
          <button className="headmenu-item headmenu-logout" onClick={() => { setMenuOpen(false); onLogout(); }}>{t('logout')}</button>
        </div>
      </>
    )}
      {lockDlg && <LockSettingsDialog session={session} onClose={() => setLockDlg(false)} />}
      {histDlg && <HistoryDialog onClose={() => setHistDlg(false)} />}
      {editing && (
        <Modal onClose={() => setEditing(false)}>
          <h3>{t('editMessNameTitle')}</h3>
          <label>{t('messName')}<input value={draft} onChange={(e) => setDraft(e.target.value)}
            placeholder={t('messNamePh')} autoFocus /></label>
          {err && <p className="err">{err}</p>}
          <div className="actions">
            <button className="ghost" onClick={() => setEditing(false)}>{t('cancel')}</button>
            <button disabled={busy || draft.trim().length < 2} onClick={saveName}>{busy ? t('saving') : t('save')}</button>
          </div>
        </Modal>
      )}
      {titleDlg && (
        <Modal onClose={() => setTitleDlg(false)}>
          <h3>{t('editPeriodTitleTitle')}</h3>
          <label>{t('periodTitleLabel')}<input value={titleDraft} onChange={(e) => setTitleDraft(e.target.value)}
            placeholder={titlePeriod ? api.periodDisplay({ ...titlePeriod, customTitle: null }, lang) : ''} autoFocus /></label>
          <p className="hint">{t('periodTitleHint')}</p>
          {titleErr && <p className="err">{titleErr}</p>}
          <div className="actions">
            <button className="ghost" onClick={() => setTitleDlg(false)}>{t('cancel')}</button>
            {titlePeriod && titlePeriod.customTitle && (
              <button className="ghost" disabled={titleBusy} onClick={() => saveTitle('')}>{t('periodTitleRevert')}</button>
            )}
            <button disabled={titleBusy || !titlePeriod} onClick={() => saveTitle(titleDraft)}>{titleBusy ? t('saving') : t('save')}</button>
          </div>
        </Modal>
      )}
    </>
  );
}

// স্থানীয় তারিখ YYYY-MM-DD (offset দিন আগে/পরে)
function localDateStr(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// তারিখ ধরে বাজার: আজকে/গতকাল বা থেকে–পর্যন্ত রেঞ্জ
function BazarByDate({ reloadKey }) {
  const { t, lang, fmt } = useLang();
  const [from, setFrom] = useState(() => localDateStr(0));
  const [to, setTo] = useState(() => localDateStr(0));
  const [items, setItems] = useState(null);
  const [err, setErr] = useState('');
  const load = async (f, t2) => {
    setErr('');
    try { setItems(await api.expensesByDate(f, t2)); }
    catch (e) { setErr(e.message); setItems([]); }
  };
  useEffect(() => { load(from, to); }, [reloadKey]);
  const preset = (offset) => {
    const d = localDateStr(offset);
    setFrom(d); setTo(d); load(d, d);
  };
  const total = (items || [])
    .filter((e) => e.status === 'approved')
    .reduce((s, e) => s + e.amount, 0);
  const stLabel = (s) => s === 'approved' ? t('stApproved') : s === 'rejected' ? t('stRejected') : t('stPending');
  return (
    <div className="card">
      <h3>{t('bazarByDate')}</h3>
      <div className="btnrow">
        <button className="ghost sm" onClick={() => preset(0)}>{t('today')}</button>
        <button className="ghost sm" onClick={() => preset(-1)}>{t('yesterday')}</button>
      </div>
      <div className="btnrow" style={{ marginTop: 8, alignItems: 'flex-end' }}>
        <label style={{ flex: 1 }}>{t('fromDate')}
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label style={{ flex: 1 }}>{t('toDate')}
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
        <button className="ghost" onClick={() => load(from, to)}>{t('showBazar')}</button>
      </div>
      {err && <p className="err">{err}</p>}
      {items === null ? <p className="dim">{t('loading')}</p>
        : !items.length ? <p className="dim">{t('noBazarInRange')}</p> : (<>
          <p className="dim">{t('bazarTotal')}: <b>{fmt(total)}</b></p>
          <div className="list">
            {items.map((e) => (
              <div className="row" key={e.id}>
                <div><b>{fmt(e.amount)}</b> · {catLabel(e.category, lang)}
                  {e.source === 'fund' && <span className="badge fundsrc">{t('srcFund')}</span>}<br />
                  <small>{e.by}{e.expenseDate ? ` · 📅 ${fmtDate(e.expenseDate, lang)}` : ''}{e.note ? ` — ${e.note}` : ''}</small>
                  <ItemsView items={e.items} /></div>
                <span className={`badge ${e.status}`}>{stLabel(e.status)}</span>
              </div>
            ))}
          </div>
        </>)}
    </div>
  );
}

// অন্য ফোনে বদল হলে সাথে সাথে রিফ্রেশ (debounce সহ)
function useLiveRefresh(refresh) {
  useEffect(() => {
    let unsub = null;
    let timer = null;
    let retry = null;
    let dead = false;
    const kick = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { if (!dead) refresh(); }, 150);
    };
    const start = () => {
      api.watchMess(kick)
        .then((u) => { if (dead) u(); else unsub = u; })
        .catch(() => { if (!dead) retry = setTimeout(start, 5000); });
    };
    start();
    // অ্যাপে ফিরে এলে / নেট ফিরলে নিজে নিজে টাটকা ডেটা
    const onVis = () => { if (document.visibilityState === 'visible') kick(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', kick);
    window.addEventListener('online', kick);
    return () => {
      dead = true; clearTimeout(timer); clearTimeout(retry);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('focus', kick);
      window.removeEventListener('online', kick);
      if (unsub) unsub();
    };
  }, []);
}

function BalanceTable({ members, payments }) {
  const { t, fmt } = useLang();
  const fs = api.fundSettlement(members || [], payments || []);
  const balCell = (r) => {
    const d = (fs.debtors || []).find((x) => x.id === r.id);
    if (d) {
      if (d.remaining < 0.5) return <span className="pos">{t('willGive')} {fmt(d.owe)} ({t('paidDone')})</span>;
      return `${t('willGive')} ${fmt(d.remaining)}`;
    }
    const c = (fs.creditors || []).find((x) => x.id === r.id);
    if (c) {
      if (c.remaining < 0.5) return <span className="pos">{t('willGet')} {fmt(c.get)} ({t('paidDone')})</span>;
      return `${t('willGet')} ${fmt(c.remaining)}`;
    }
    return <span className="dim">—</span>;
  };
  const cellClass = (r) => {
    const d = (fs.debtors || []).find((x) => x.id === r.id);
    if (d) return d.remaining < 0.5 ? 'pos' : 'neg';
    const c = (fs.creditors || []).find((x) => x.id === r.id);
    if (c) return 'pos';
    return '';
  };
  return (
    <>
      <div className="stats">
        <div className="stat"><span>{t('totalExpense')}</span><b>{fmt(fs.total)}</b></div>
        <div className="stat"><span>{t('perHead')}</span><b>{fmt(fs.share)}</b></div>
        <div className="stat"><span>{t('fundInHand')}</span><b>{fmt(fs.fundBalance != null ? fs.fundBalance : fs.fundTotal)}</b></div>
      </div>
      <table className="tbl">
        <thead><tr><th>{t('thName')}</th><th>{t('thPaid')}</th><th>{t('thAdvance')}</th><th>{t('thTotalDep')}</th><th>{t('thBalance')}</th></tr></thead>
        <tbody>
          {fs.rows.map((r, i) => (
            <tr key={r.id || i}>
              <td>{r.display_name}{r.role === 'admin' ? ' 👑' : ''}{r.active === false ? t('inactiveSuffix') : ''}</td>
              <td>{fmt(r.paidOwn != null ? r.paidOwn : r.paid)}</td>
              <td>{fmt(r.advance)}</td>
              <td><b>{fmt(r.contributed)}</b></td>
              <td className={cellClass(r)}>
                {balCell(r)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function buildCopy(monthLabel, fs, t, fmt, lang, expenses, payments, members) {
  const lines = [];
  lines.push(`📊 ${monthLabel}`);
  lines.push(`${t('copyL1')} ${fmt(fs.total)} | ${t('copyL2')} ${fmt(fs.share)} | ${t('copyL3')} ${fmt(fs.fundTotal)}`);
  lines.push('');
  for (const r of fs.rows) {
    // মিটমাটের সাথে মিলিয়ে — remaining দেখাও, net নয়
    const d = (fs.debtors || []).find((x) => x.id === r.id);
    const c = (fs.creditors || []).find((x) => x.id === r.id);
    let st;
    if (d) {
      st = d.remaining < 0.5 ? `${t('willGive')} ${fmt(d.owe)} (${t('paidDone')})` : `${t('willGive')} ${fmt(d.remaining)}`;
    } else if (c) {
      st = c.remaining < 0.5 ? `${t('willGet')} ${fmt(c.get)} (${t('paidDone')})` : `${t('willGet')} ${fmt(c.remaining)}`;
    } else {
      st = fmt(0);
    }
    lines.push(`${r.display_name} — ${st}`);
  }
  // খরচের detail: কে, কবে, কী বাবদ, কত, উৎস
  const expList = (expenses || []).filter((e) => e && e.amount > 0);
  if (expList.length) {
    lines.push('');
    lines.push(t('copyExpDetail') || '🧾 খরচের বিবরণ:');
    const nameOf = (id) => (members || []).find((m) => m.id === id)?.display_name || '?';
    for (const e of expList) {
      const who = e.by || nameOf(e.byId) || '?';
      const when = e.expenseDate ? fmtDate(e.expenseDate, lang) : '';
      const what = catLabel(e.category, lang);
      const src = e.source === 'fund' ? ` (${t('srcFundShort') || 'ফান্ড'})` : '';
      lines.push(`  • ${who}${when ? ` · ${when}` : ''} · ${what}: ${fmt(e.amount)}${src}${e.note ? ` — ${e.note}` : ''}`);
    }
  }
  lines.push('');
  lines.push(t('copySettlement'));
  lines.push(t('fundInTitle') + ':');
  if (!fs.debtors.length) lines.push('  -');
  for (const d of fs.debtors) {
    const st = d.remaining < 0.5 ? t('paidDone') : `${t('dueLeft')} ${fmt(d.remaining)}`;
    lines.push(`  ${d.display_name}: ${fmt(d.owe)} (${st})`);
  }
  lines.push(t('fundOutTitle') + ':');
  if (!fs.creditors.length) lines.push('  -');
  for (const c of fs.creditors) {
    const st = c.remaining < 0.5 ? t('paidDone') : `${t('dueLeft')} ${fmt(c.remaining)}`;
    lines.push(`  ${c.display_name}: ${fmt(c.get)} (${st})`);
  }
  // পেমেন্ট হিস্ট্রি (তারিখসহ)
  const payList = (payments || []).filter((p) => p && p.amount > 0);
  if (payList.length) {
    lines.push('');
    lines.push(t('payHistory') + ':');
    const nameOf = (id) => (members || []).find((m) => m.id === id)?.display_name || '?';
    const sorted = payList.slice().sort((a, b) => String(a.paymentDate || a.at || '').localeCompare(String(b.paymentDate || b.at || '')));
    for (const p of sorted) {
      const when = p.paymentDate ? fmtDate(p.paymentDate, lang) : '';
      const dir = p.kind === 'in' ? `${nameOf(p.memberId)} → ${t('fundTotal').replace(':', '')}` : `${t('fundTotal').replace(':', '')} → ${nameOf(p.memberId)}`;
      lines.push(`  • ${when ? when + ' · ' : ''}${dir}: ${fmt(p.amount)}`);
    }
  }
  return lines.join('\n');
}

// ফান্ড মিটমাট সেকশন: 📥 ফান্ডে জমা দেবে / 📤 ফান্ড থেকে পাবে + পেমেন্ট রেকর্ড + কপি
function SettlementSection({ members, payments, expenses, monthId, monthLabel, admin, onDone }) {
  const { t, fmt, lang } = useLang();
  const [payDlg, setPayDlg] = useState(null);
  const [delPay, setDelPay] = useState(null);
  const [copied, setCopied] = useState(false);
  const [err, setErr] = useState('');
  const fs = api.fundSettlement(members || [], payments || []);
  const payList = (payments || []).slice().sort((a, b) => (a.at < b.at ? 1 : -1));
  const nameOf = (id) => (members || []).find((m) => m.id === id)?.display_name || '?';

  const doCopy = async () => {
    const ok = await copyText(buildCopy(monthLabel, fs, t, fmt, lang, expenses, payments, members));
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };
  const delPayment = async () => {
    const p = delPay; setDelPay(null); setErr('');
    try { await api.deletePayment(p.id); onDone && onDone(); }
    catch (e2) { setErr(e2.message); }
  };

  return (
    <div className="card">
      <h3>💰 {t('copySettlement').replace('💰 ', '')}</h3>
      <p className="dim">{t('fundTotal')} <b>{fmt(fs.fundTotal)}</b>{fs.fundSpent > 0.5 && <> · {t('fundSpent')}: <b>{fmt(fs.fundSpent)}</b> · {t('fundBalance')}: <b>{fmt(fs.fundBalance)}</b></>}</p>
      {(fs.dueIn > 0.5 || fs.dueOut > 0.5) && (
        <p className="dim">{t('totalDue')}: <b>{t('dueCollect')} {fmt(fs.dueIn)} · {t('duePayout')} {fmt(fs.dueOut)}</b></p>
      )}
      <p className="hint">{t('fundNote')}</p>
      {err && <p className="err">{err}</p>}

      <h4>{t('fundInTitle')}</h4>
      {!fs.debtors.length && <p className="dim">{t('nothing')}</p>}
      {fs.debtors.map((d) => (
        <div className="row" key={d.id}>
          <div><b>{d.display_name}</b>: {fmt(d.owe)}{' '}
            <small className={d.remaining < 0.5 ? 'pos' : 'neg'}>
              {d.remaining < 0.5 ? t('paidDone') : `${t('dueLeft')}: ${fmt(d.remaining)}`}
            </small></div>
          {admin && d.remaining > 0.5 && (
            <button className="ghost sm" onClick={() => setPayDlg({ memberId: d.id, name: d.display_name, kind: 'in', max: d.remaining, monthId })}>
              {t('markPaid')}
            </button>
          )}
        </div>
      ))}

      <h4>{t('fundOutTitle')}</h4>
      {!fs.creditors.length && <p className="dim">{t('nothing')}</p>}
      {fs.creditors.map((c) => (
        <div className="row" key={c.id}>
          <div><b>{c.display_name}</b>: {fmt(c.get)}{' '}
            <small className={c.remaining < 0.5 ? 'pos' : 'neg'}>
              {c.remaining < 0.5 ? t('paidDone') : `${t('dueLeft')}: ${fmt(c.remaining)}`}
            </small></div>
          {admin && c.remaining > 0.5 && (
            <button className="ghost sm" onClick={() => setPayDlg({ memberId: c.id, name: c.display_name, kind: 'out', max: c.remaining, monthId })}>
              {t('markPaid')}
            </button>
          )}
        </div>
      ))}

      <div className="btnrow" style={{ marginTop: 8 }}>
        <button className="ghost sm" onClick={doCopy}>{copied ? t('copied') : t('copyBtn')}</button>
      </div>

      {payList.length > 0 && (
        <>
          <h4 style={{ marginTop: 12 }}>{t('payHistory')}</h4>
          {payList.map((p) => (
            <div className="row" key={p.id}>
              <div><small>
                {p.paymentDate ? `📅 ${fmtDate(p.paymentDate, lang)} · ` : ''}
                {p.kind === 'in' ? `${nameOf(p.memberId)} → ${t('fundTotal').replace(':', '')}` : `${t('fundTotal').replace(':', '')} → ${nameOf(p.memberId)}`}
                : <b>{fmt(p.amount)}</b>{p.note ? ` — ${p.note}` : ''}
              </small></div>
              {admin && (
                <button className="ghost sm danger" onClick={() => setDelPay(p)}>🗑️</button>
              )}
            </div>
          ))}
        </>
      )}

      {payDlg && (
        <PaymentDialog info={payDlg}
          onClose={() => setPayDlg(null)}
          onDone={() => { setPayDlg(null); onDone && onDone(); }} />
      )}
      {delPay && (
        <ConfirmDialog message={t('payDeleteQ')} okLabel={t('delete')}
          onOk={delPayment} onCancel={() => setDelPay(null)} />
      )}
    </div>
  );
}

function PaymentDialog({ info, onClose, onDone }) {
  const { t, fmt } = useLang();
  const [amount, setAmount] = useState(String(Math.round(info.max)));
  const [note, setNote] = useState('');
  const [payDate, setPayDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [confirming, setConfirming] = useState(false);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const go = async (e) => {
    e.preventDefault(); setMsg('');
    if (!payDate) { setMsg(t('errPrefix') + t('expDateReq')); return; }
    const amt = Number(amount) || 0;
    // Client-side overpayment guard — সার্ভারেও আছে
    if (amt > info.max + 0.5) {
      setMsg(t('errPrefix') + t('payOverMax', { max: fmt(Math.round(info.max)) }));
      return;
    }
    if (!confirming) { setConfirming(true); return; }
    setBusy(true);
    try {
      await api.recordPayment(info.monthId, info.memberId, info.kind, Number(amount), note, payDate);
      onDone();
    } catch (e2) { setMsg(t('errPrefix') + e2.message); }
    setBusy(false);
  };
  return (
    <Modal onClose={onClose}>
      <form onSubmit={go}>
        <h3>{t('payDialogTitle')}</h3>
        <p className="dim">{t(info.kind === 'in' ? 'payInLabel' : 'payOutLabel', { name: info.name })}</p>
        <label>{t('payAmount')}<input type="number" min="1" step="any" value={amount}
          onChange={(e) => { setAmount(e.target.value); setConfirming(false); }} required /></label>
        <label>{t('payDateLabel')}<input type="date" value={payDate}
          onChange={(e) => { setPayDate(e.target.value); setConfirming(false); }} required /></label>
        <label><input value={note} onChange={(e) => setNote(e.target.value)}
          placeholder={t('payNotePh')} /></label>
        {confirming && (
          <p className="confirmbox">⚠️ {t('payConfirmMsg', { amount: fmt(Number(amount) || 0) })}</p>
        )}
        {msg && <p className="err">{msg}</p>}
        <div className="btnrow">
          <button disabled={busy}>{busy ? t('saving') : confirming ? t('payYes') : t('paySave')}</button>
          {confirming
            ? <button type="button" className="ghost" onClick={() => setConfirming(false)}>{t('payNo')}</button>
            : <button type="button" className="ghost" onClick={onClose}>{t('cancel')}</button>}
        </div>
      </form>
    </Modal>
  );
}

function CategoryBreakdown({ items }) {
  const { t, lang, fmt } = useLang();
  if (!items || !items.length) return null;
  return (
    <div className="card">
      <h3>{t('catBreakdown')}</h3>
      {items.map((c) => (
        <p key={c.category} className="settle">{catLabel(c.category, lang)}: <b>{fmt(c.total)}</b></p>
      ))}
    </div>
  );
}

function History({ reloadKey, admin }) {
  const { t, lang, fmt } = useLang();
  const [hist, setHist] = useState(null);
  const [open, setOpen] = useState(null);
  const [expanded, setExpanded] = useState(null);
  const [rk, setRk] = useState(0);
  useEffect(() => {
    api.monthHistory().then(setHist).catch(() => setHist([]));
  }, [reloadKey, rk]);
  if (hist === null) return <p className="center">{t('loading')}</p>;
  if (!hist.length) return <p className="center dim">{t('noClosedYet')}</p>;
  const label = (h) => api.periodDisplay(h, lang);
  return hist.map((h, i) => {
    const isExp = expanded === h.id;
    return (
    <div className="card" key={h.id || i}>
      <h3
        style={{ cursor: 'pointer' }}
        onClick={() => setExpanded(isExp ? null : h.id)}
      >
        {isExp ? '▼' : '▶'} {label(h)}
      </h3>
      <p className="dim">{t('fundTotal')} <b>{fmt(h.total_advance)}</b></p>
      {isExp && (<>
      <BalanceTable members={h.members || []} payments={h.payments || []} />
      <SettlementSection members={h.members || []} payments={h.payments || []} expenses={h.expenses || []}
        monthId={h.id} monthLabel={label(h)} admin={admin}
        onDone={() => setRk((r) => r + 1)} />
      <CategoryBreakdown items={h.byCategory} />
      {admin && (
        <button className="ghost sm" onClick={() => setOpen(open === h.id ? null : h.id)}>
          {open === h.id ? t('hideRecords') : t('viewRecords')}
        </button>
      )}
      {admin && open === h.id && (
        <HistoryDetail monthId={h.id} onChanged={() => setRk((r) => r + 1)} />
      )}
      </>)}
    </div>
    );
  });
}

// বন্ধ পিরিয়ডের raw রেকর্ড — ভুল ঠিক করার জন্য (শুধু অ্যাডমিন)
function HistoryDetail({ monthId, onChanged }) {
  const { t } = useLang();
  const [rec, setRec] = useState(null);
  const load = () => api.monthRecords(monthId).then(setRec).catch(() => setRec({ expenses: [], advances: [] }));
  useEffect(() => { load(); }, [monthId]);
  if (!rec) return <p className="dim">{t('loading')}</p>;
  const done = () => { load(); onChanged && onChanged(); };
  return (<>
    <h4>{t('expensesTitle')}</h4>
    <ExpenseList items={rec.expenses} admin onDone={done} />
    <h4>{t('advancesTitle')}</h4>
    <AdvanceList items={rec.advances} onDone={done} />
  </>);
}

function ExpenseForm({ members, onDone }) {
  const { t } = useLang();
  const [mode, setMode] = useState('single');
  return (<>
    <div className="tabs sm">
      <button className={mode === 'single' ? 'on' : ''} onClick={() => setMode('single')}>{t('modeSingle')}</button>
      <button className={mode === 'split' ? 'on' : ''} onClick={() => setMode('split')}>{t('modeSplit')}</button>
    </div>
    {mode === 'single'
      ? <SingleExpenseForm onDone={onDone} />
      : <SplitExpenseForm members={members} onDone={onDone} />}
  </>);
}

function SingleExpenseForm({ onDone }) {
  const { t, lang } = useLang();
  const [itemMode, setItemMode] = useState(false);
  const [items, setItems] = useState([emptyItem(), emptyItem()]);
  const [amount, setAmount] = useState('');
  const [cat, setCat] = useState(api.CATEGORIES[0]);
  const [note, setNote] = useState('');
  const [expDate, setExpDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [source, setSource] = useState('own');
  const [msg, setMsg] = useState('');
  const go = async (e) => {
    e.preventDefault(); setMsg('');
    if (!expDate) { setMsg(t('errPrefix') + t('expDateReq')); return; }
    const clean = items.filter((it) => it.name.trim() && Number(it.price) > 0);
    if (itemMode && !clean.length) { setMsg(t('errPrefix') + t('itemNeedOne')); return; }
    try {
      await api.submitExpense(itemMode ? clean.reduce((x, it) => x + Number(it.price), 0) : Number(amount), cat, note,
        { source, expenseDate: expDate, ...(itemMode ? { items: clean } : {}) });
      setAmount(''); setNote(''); setItems([emptyItem(), emptyItem()]);
      setExpDate(new Date().toISOString().slice(0, 10));
      setSource('own');
      setMsg(t('sent'));
      onDone && onDone();
    } catch (e2) { setMsg(t('errPrefix') + e2.message); }
  };
  return (
    <form className="card" onSubmit={go}>
      <h3>{t('addExpense')}</h3>
      <div className="tabs modetoggle">
        <button type="button" className={!itemMode ? 'on' : ''} onClick={() => setItemMode(false)}>{t('singleMode')}</button>
        <button type="button" className={`itemmode-btn${itemMode ? ' on' : ''}`} onClick={() => setItemMode(true)}>{t('itemModeBtn')}</button>
      </div>
      {itemMode
        ? <ItemRows items={items} setItems={setItems} />
        : <label>{t('amount')}<input type="number" min="1" step="any" value={amount}
            onChange={(e) => setAmount(e.target.value)} placeholder={t('amountPh')} required /></label>}
      <label>{t('expDateLabel')}<input type="date" value={expDate}
        onChange={(e) => setExpDate(e.target.value)} required /></label>
      <label>{t('srcLabel')}
        <div className="tabs sm">
          <button type="button" className={source === 'own' ? 'on' : ''} onClick={() => setSource('own')}
            title={t('srcOwnHint')}>{t('srcOwn')}</button>
          <button type="button" className={source === 'fund' ? 'on' : ''} onClick={() => setSource('fund')}
            title={t('srcFundHint')}>{t('srcFund')}</button>
        </div></label>
      <label>{t('category')}
        <select value={cat} onChange={(e) => setCat(e.target.value)}>
          {api.CATEGORIES.map((c) => <option key={c} value={c}>{catLabel(c, lang)}</option>)}
        </select></label>
      <label>{t('noteOpt')}<input value={note} onChange={(e) => setNote(e.target.value)}
        placeholder={t('notePh')} /></label>
      <button>{t('send')}</button>
      {msg && <p className="msg">{msg}</p>}
    </form>
  );
}

function SplitExpenseForm({ members, onDone }) {
  const { t, lang } = useLang();
  const actives = (members || []).filter((m) => m.active !== false);
  const [amount, setAmount] = useState('');
  const [cat, setCat] = useState(api.CATEGORIES[0]);
  const [note, setNote] = useState('');
  const [expDate, setExpDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [source, setSource] = useState('own');
  const [sel, setSel] = useState({});
  const [shares, setShares] = useState({});
  const [msg, setMsg] = useState('');
  const toggle = (id) => setSel((s) => ({ ...s, [id]: !s[id] }));
  const ids = actives.filter((m) => sel[m.id]).map((m) => m.id);
  const equalSplit = () => {
    const total = Number(amount);
    if (!ids.length || !(total > 0)) return;
    const base = Math.floor(total / ids.length);
    let rem = Math.round(total - base * ids.length);
    const sh = {};
    ids.forEach((id) => { sh[id] = String(base + (rem-- > 0 ? 1 : 0)); });
    setShares(sh);
  };
  const sumShares = ids.reduce((s, id) => s + Number(shares[id] || 0), 0);
  const go = async (e) => {
    e.preventDefault(); setMsg('');
    if (!expDate) { setMsg(t('expDateReq')); return; }
    if (ids.length < 2) { setMsg(t('splitNeed2')); return; }
    if (Math.abs(sumShares - Number(amount)) > 0.01) { setMsg(t('splitSumMismatch')); return; }
    try {
      await api.submitSplitExpense({
        amount: Number(amount),
        category: cat,
        note,
        source,
        expenseDate: expDate,
        splits: ids.map((id) => ({ memberId: id, amount: Number(shares[id]) })),
      });
      setAmount(''); setNote(''); setSel({}); setShares({});
      setExpDate(new Date().toISOString().slice(0, 10));
      setSource('own');
      setMsg(t('sent'));
      onDone && onDone();
    } catch (e2) { setMsg(t('errPrefix') + e2.message); }
  };
  return (
    <form className="card" onSubmit={go}>
      <h3>{t('addExpense')} — {t('modeSplit')}</h3>
      <label>{t('amount')}<input type="number" min="1" step="any" value={amount}
        onChange={(e) => setAmount(e.target.value)} placeholder={t('amountPh')} required /></label>
      <label>{t('expDateLabel')}<input type="date" value={expDate}
        onChange={(e) => setExpDate(e.target.value)} required /></label>
      <label>{t('srcLabel')}
        <div className="tabs sm">
          <button type="button" className={source === 'own' ? 'on' : ''} onClick={() => setSource('own')}>{t('srcOwn')}</button>
          <button type="button" className={source === 'fund' ? 'on' : ''} onClick={() => setSource('fund')}>{t('srcFund')}</button>
        </div></label>
      <label>{t('category')}
        <select value={cat} onChange={(e) => setCat(e.target.value)}>
          {api.CATEGORIES.map((c) => <option key={c} value={c}>{catLabel(c, lang)}</option>)}
        </select></label>
      <label>{t('noteOpt')}<input value={note} onChange={(e) => setNote(e.target.value)}
        placeholder={t('notePh')} /></label>
      <p className="dim">{t('splitSelect')}</p>
      <div className="list">
        {actives.map((m) => (
          <div className="row" key={m.id}>
            <label className="checkrow">
              <input type="checkbox" checked={!!sel[m.id]} onChange={() => toggle(m.id)} />
              <b>{m.display_name}</b>
            </label>
            {sel[m.id] && (
              <input type="number" min="1" step="any" className="shareshort"
                value={shares[m.id] || ''} onChange={(e) => setShares({ ...shares, [m.id]: e.target.value })}
                placeholder={t('amount')} />
            )}
          </div>
        ))}
      </div>
      <div className="btnrow">
        <button type="button" className="ghost" onClick={equalSplit}>{t('equalSplit')}</button>
        <span className="dim">{t('amount')}: {sumShares}/{amount || 0}</span>
      </div>
      <button>{t('send')}</button>
      {msg && <p className="msg">{msg}</p>}
    </form>
  );
}

/* ================= Admin ================= */

function ExpenseEditDialog({ expense, onClose, onDone }) {
  const { t, lang } = useLang();
  const [amount, setAmount] = useState(String(expense.amount ?? ''));
  const [cat, setCat] = useState(expense.category || api.CATEGORIES[0]);
  const [note, setNote] = useState(expense.note || '');
  const [expDate, setExpDate] = useState(expense.expenseDate || new Date().toISOString().slice(0, 10));
  const [source, setSource] = useState(expense.source === 'fund' ? 'fund' : 'own');
  const [itemMode, setItemMode] = useState(Array.isArray(expense.items) && expense.items.length > 0);
  const [items, setItems] = useState(
    Array.isArray(expense.items) && expense.items.length
      ? expense.items.map((it) => ({ ...it, qty: it.qty ?? '', price: String(it.price ?? '') }))
      : [emptyItem(), emptyItem()]);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const go = async (e) => {
    e.preventDefault(); setMsg('');
    const clean = items.filter((it) => String(it.name).trim() && Number(it.price) > 0);
    if (itemMode && !clean.length) { setMsg(t('errPrefix') + t('itemNeedOne')); return; }
    setBusy(true);
    try {
      const amt = itemMode ? clean.reduce((x, it) => x + Number(it.price), 0) : Number(amount);
      await api.updateExpense(expense.id, { amount: amt, category: cat, note, source, expenseDate: expDate, items: itemMode ? clean : null });
      onDone();
    } catch (e2) { setMsg(t('errPrefix') + e2.message); }
    setBusy(false);
  };
  return (
    <Modal onClose={onClose}>
      <form onSubmit={go}>
        <h3>{t('editExpense')}</h3>
        <div className="tabs sm">
          <button type="button" className={!itemMode ? 'on' : ''} onClick={() => setItemMode(false)}>{t('singleMode')}</button>
          <button type="button" className={itemMode ? 'on' : ''} onClick={() => setItemMode(true)}>🧾 {t('itemMode')}</button>
        </div>
        {itemMode
          ? <ItemRows items={items} setItems={setItems} />
          : <label>{t('amount')}<input type="number" min="1" step="any" value={amount}
              onChange={(e) => setAmount(e.target.value)} required /></label>}
        <label>{t('expDateLabel')}<input type="date" value={expDate}
          onChange={(e) => setExpDate(e.target.value)} required /></label>
        <label>{t('srcLabel')}
          <div className="tabs sm">
            <button type="button" className={source === 'own' ? 'on' : ''} onClick={() => setSource('own')}>{t('srcOwn')}</button>
            <button type="button" className={source === 'fund' ? 'on' : ''} onClick={() => setSource('fund')}>{t('srcFund')}</button>
          </div></label>
        <label>{t('category')}
          <select value={cat} onChange={(e) => setCat(e.target.value)}>
            {api.CATEGORIES.map((c) => <option key={c} value={c}>{catLabel(c, lang)}</option>)}
          </select></label>
        <label>{t('noteOpt')}<input value={note} onChange={(e) => setNote(e.target.value)} /></label>
        {msg && <p className="err">{msg}</p>}
        <div className="btnrow">
          <button disabled={busy}>{busy ? t('saving') : t('save')}</button>
          <button type="button" className="ghost" onClick={onClose}>{t('cancel')}</button>
        </div>
      </form>
    </Modal>
  );
}

function AdvanceEditDialog({ advance, onClose, onDone }) {
  const { t } = useLang();
  const [amount, setAmount] = useState(String(advance.amount ?? ''));
  const [note, setNote] = useState(advance.note || '');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const go = async (e) => {
    e.preventDefault(); setMsg(''); setBusy(true);
    try {
      await api.updateAdvance(advance.id, { amount: Number(amount), note });
      onDone();
    } catch (e2) { setMsg(t('errPrefix') + e2.message); }
    setBusy(false);
  };
  return (
    <Modal onClose={onClose}>
      <form onSubmit={go}>
        <h3>{t('editAdvance')} ({advance.memberName})</h3>
        <label>{t('amount')}<input type="number" min="1" step="any" value={amount}
          onChange={(e) => setAmount(e.target.value)} required /></label>
        <label>{t('noteOpt')}<input value={note} onChange={(e) => setNote(e.target.value)} /></label>
        {msg && <p className="err">{msg}</p>}
        <div className="btnrow">
          <button disabled={busy}>{busy ? t('saving') : t('save')}</button>
          <button type="button" className="ghost" onClick={onClose}>{t('cancel')}</button>
        </div>
      </form>
    </Modal>
  );
}

function AdminApp({ session, onLogout }) {
  const { t, lang } = useLang();
  const [tab, setTab] = useState('dash');
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    setFailed(false);
    let dead = false;
    api.dashboard().then((d) => { if (!dead) setData(d); }).catch(() => { if (!dead) setFailed(true); });
    return () => { dead = true; };
  }, [reload]);
  const refresh = () => { setFailed(false); setReload((r) => r + 1); };
  useLiveRefresh(refresh);
  const periodLabel = data ? api.periodDisplay(data.month, lang) : '';

  return (
    <div className="wrap">
      <Header session={session} onLogout={onLogout} onRefresh={refresh} onTitleSaved={(ct) => setData((d) => (d ? { ...d, month: { ...d.month, customTitle: ct } } : d))} reloadKey={reload} />
      <div className="tabs">
        {[['dash', t('tabDash')], ['add', t('tabAdd')], ['pending', t('tabPending')], ['members', t('tabMembers')],
          ['adv', t('tabAdv')], ['month', t('tabPeriod')]].map(([k, l]) => (
          <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>
        ))}
      </div>
      {failed
        ? <div className="card"><h3>{t('dataFail')}</h3>
            <p className="dim">{t('checkNet')}</p>
            <div className="btnrow">
              <button onClick={refresh}>{t('retry')}</button>
              <button className="ghost" onClick={onLogout}>{t('goLogin')}</button>
            </div></div>
        : !data ? <p className="center">{t('loading')}</p> : <>
        {tab === 'dash' && <>
          <h2>{periodLabel}</h2>
          <BalanceTable members={data.members} payments={data.payments || []} />
          <SettlementSection members={data.members} payments={data.payments || []} expenses={data.approvedExpenses || []}
            monthId={data.month.id} monthLabel={periodLabel} admin onDone={refresh} />
          <CategoryBreakdown items={data.byCategory} />
          <BazarByDate reloadKey={reload} />
        </>}
        {tab === 'add' && <>
          <ExpenseForm members={data.members} onDone={refresh} />
          <h3>{t('recentExpense')}</h3>
          <ExpenseList items={data.recent} admin onDone={refresh} />
        </>}
        {tab === 'pending' && <PendingList items={data.pending} onDone={refresh} />}
        {tab === 'members' && <MemberManager session={session} onDone={refresh} />}
        {tab === 'adv' && <>
          <AdvanceForm members={data.members} onDone={refresh} />
          <h3>{t('thisPeriodAdvance')}</h3>
          <AdvanceList items={data.advances} onDone={refresh} />
        </>}
        {tab === 'month' && <MonthManager month={data.month} onDone={refresh} reloadKey={reload} />}
      </>}
    </div>
  );
}

function ExpenseList({ items, admin, onDone }) {
  const { t, lang, fmt } = useLang();
  const [editing, setEditing] = useState(null);
  const [confirmDel, setConfirmDel] = useState(null);
  const [err, setErr] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  if (!items || !items.length) return <p className="dim">{t('nothing')}</p>;
  const del = async () => {
    const e = confirmDel; setConfirmDel(null); setErr('');
    try { await api.deleteExpense(e.id); onDone && onDone(); }
    catch (e2) { setErr(e2.message); }
  };
  const stLabel = (s) => s === 'approved' ? t('stApproved') : s === 'rejected' ? t('stRejected') : t('stPending');
  // তারিখ রেঞ্জ ফিল্টার (শুধু দেখানো — ডেটা/হিসাব বদলায় না)
  const filtering = !!(from || to);
  const shown = !filtering ? items : items.filter((e) => {
    const d = e.expenseDate || '';
    if (!d) return false;
    if (from && d < from) return false;
    if (to && d > to) return false;
    return true;
  });
  const rangeTotal = shown
    .filter((e) => e.status === 'approved')
    .reduce((s, e) => s + (Number(e.amount) || 0), 0);
  return (
    <div className="list">
      <div className="datefilter">
        <label>{t('fromDate')}
          <input type="date" value={from} max={to || undefined}
            onChange={(e) => setFrom(e.target.value)} /></label>
        <label>{t('toDate')}
          <input type="date" value={to} min={from || undefined}
            onChange={(e) => setTo(e.target.value)} /></label>
        {filtering && (
          <button type="button" className="ghost sm datefilter-clear"
            onClick={() => { setFrom(''); setTo(''); }}>{t('showAllDates')}</button>
        )}
      </div>
      {filtering && (
        <p className="dim range-total">{t('rangeTotal')}: <b>{fmt(rangeTotal)}</b></p>
      )}
      {err && <p className="err">{err}</p>}
      {!shown.length && <p className="dim">{t('noExpenseInRange')}</p>}
      {shown.map((e) => (
        <div className="row exprow" key={e.id}>
          <div className="exp-main">
            <div className="exp-top"><b>{fmt(e.amount)}</b> · {catLabel(e.category, lang)}
              {e.source === 'fund' && <span className="badge fundsrc" title={t('srcFundHint')}>{t('srcFund')}</span>}</div>
            <div className="exp-meta">
              <span>{e.by}</span>
              {e.expenseDate && <span className="exp-date">📅 {fmtDate(e.expenseDate, lang)}</span>}
            </div>
            {e.note && <div className="exp-note">{e.note}</div>}
            <ItemsView items={e.items} />
          </div>
          <div className="exp-side">
            <span className={`badge ${e.status}`}>{stLabel(e.status)}</span>
            {admin && (
              <div className="exp-actions">
                <button className="ghost sm iconbtn" onClick={() => setEditing(e)}>✏️</button>
                <button className="ghost sm danger iconbtn" onClick={() => setConfirmDel(e)}>🗑️</button>
              </div>
            )}
          </div>
        </div>
      ))}
      {editing && <ExpenseEditDialog expense={editing}
        onClose={() => setEditing(null)}
        onDone={() => { setEditing(null); onDone && onDone(); }} />}
      {confirmDel && (
        <ConfirmDialog message={t('deleteQ', { item: `${fmt(confirmDel.amount)} · ${catLabel(confirmDel.category, lang)}` })}
          okLabel={t('delete')} onOk={del} onCancel={() => setConfirmDel(null)} />
      )}
    </div>
  );
}

function AdvanceList({ items, onDone }) {
  const { t, fmt } = useLang();
  const [editing, setEditing] = useState(null);
  const [confirmDel, setConfirmDel] = useState(null);
  const [err, setErr] = useState('');
  if (!items || !items.length) return <p className="dim">{t('noAdvance')}</p>;
  const del = async () => {
    const a = confirmDel; setConfirmDel(null); setErr('');
    try { await api.deleteAdvance(a.id); onDone && onDone(); }
    catch (e2) { setErr(e2.message); }
  };
  return (
    <div className="list">
      {err && <p className="err">{err}</p>}
      {items.map((a) => (
        <div className="row" key={a.id}>
          <div><b>{fmt(a.amount)}</b> · {a.memberName}<br />
            <small>{a.note || t('noNote')}</small></div>
          <div className="btnrow">
            <button className="ghost sm" onClick={() => setEditing(a)}>✏️</button>
            <button className="ghost sm danger" onClick={() => setConfirmDel(a)}>🗑️</button>
          </div>
        </div>
      ))}
      {editing && <AdvanceEditDialog advance={editing}
        onClose={() => setEditing(null)}
        onDone={() => { setEditing(null); onDone && onDone(); }} />}
      {confirmDel && (
        <ConfirmDialog message={t('qDeleteAdvance', { name: confirmDel.memberName, amount: fmt(confirmDel.amount) })}
          okLabel={t('delete')} onOk={del} onCancel={() => setConfirmDel(null)} />
      )}
    </div>
  );
}

function PendingList({ items, onDone }) {
  const { t, lang, fmt } = useLang();
  const [note, setNote] = useState({});
  const [err, setErr] = useState('');
  const [editing, setEditing] = useState(null);
  const [confirmDel, setConfirmDel] = useState(null);
  if (!items || !items.length) return <p className="center dim">{t('noPending')}</p>;
  const act = async (id, ok) => {
    setErr('');
    try { await api.reviewExpense(id, ok, note[id] || ''); onDone(); }
    catch (e) { setErr(e.message); }
  };
  const del = async () => {
    const e = confirmDel; setConfirmDel(null); setErr('');
    try { await api.deleteExpense(e.id); onDone(); }
    catch (e2) { setErr(e2.message); }
  };
  return (
    <div className="list">
      {err && <p className="err">{err}</p>}
      {items.map((e) => (
        <div className="card" key={e.id}>
          <p><b>{fmt(e.amount)}</b> · {catLabel(e.category, lang)} — {e.by}
            {e.source === 'fund' && <span className="badge fundsrc">{t('srcFund')}</span>}<br />
            <small>{e.expenseDate ? `📅 ${fmtDate(e.expenseDate, lang)} · ` : ''}{e.note || t('noNote')}</small></p>
          <ItemsView items={e.items} />
          <input placeholder={t('noteOpt')} value={note[e.id] || ''}
            onChange={(ev) => setNote({ ...note, [e.id]: ev.target.value })} />
          <div className="btnrow">
            <button className="ok" onClick={() => act(e.id, true)}>{t('approve')}</button>
            <button className="no" onClick={() => act(e.id, false)}>{t('cancel')}</button>
            <button className="ghost sm" onClick={() => setEditing(e)}>{t('editFix')}</button>
            <button className="ghost sm danger" onClick={() => setConfirmDel(e)}>🗑️</button>
          </div>
        </div>
      ))}
      {editing && <ExpenseEditDialog expense={editing}
        onClose={() => setEditing(null)}
        onDone={() => { setEditing(null); onDone(); }} />}
      {confirmDel && (
        <ConfirmDialog message={t('deleteQ', { item: `${fmt(confirmDel.amount)} · ${catLabel(confirmDel.category, lang)}` })}
          okLabel={t('delete')} onOk={del} onCancel={() => setConfirmDel(null)} />
      )}
    </div>
  );
}

function MemberManager({ session, onDone }) {
  const { t } = useLang();
  const [list, setList] = useState([]);
  const [u, setU] = useState(''); const [p, setP] = useState(''); const [n, setN] = useState('');
  const [ph, setPh] = useState('');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [confirmActive, setConfirmActive] = useState(null);
  const [confirmRole, setConfirmRole] = useState(null);
  const [promptPw, setPromptPw] = useState(null);
  const [promptPhone, setPromptPhone] = useState(null);
  const load = () => api.members().then(setList).catch(() => {});
  useEffect(() => { load(); }, []);
  const add = async (e) => {
    e.preventDefault(); setMsg(''); setErr('');
    try { await api.addMember(u, p, n, ph); setU(''); setP(''); setN(''); setPh(''); load(); onDone(); setMsg(t('memberAdded')); }
    catch (e2) { setMsg(t('errPrefix') + e2.message); }
  };
  const savePhone = async (np) => {
    const m = promptPhone; setPromptPhone(null); setErr('');
    try { await api.setMemberPhone(m.id, np); load(); setMsg(t('phoneSaved')); }
    catch (e2) { setErr(e2.message); }
  };
  const toggleActive = async () => {
    const m = confirmActive; setConfirmActive(null); setErr('');
    try { await api.setMemberActive(m.id, !m.active); load(); onDone(); }
    catch (e2) { setErr(e2.message); }
  };
  const doRole = async () => {
    const { m, role } = confirmRole; setConfirmRole(null); setErr('');
    try {
      const r = await api.setMemberRole(m.id, role);
      if (r.selfDemoted) {
        const s = JSON.parse(localStorage.getItem('mh_session'));
        s.user.role = 'member';
        localStorage.setItem('mh_session', JSON.stringify(s));
        window.location.reload();
        return;
      }
      load(); onDone();
      setMsg(t(role === 'admin' ? 'nowAdmin' : 'nowMember', { name: m.display_name }));
    } catch (e2) { setErr(e2.message); }
  };
  const reset = async (np) => {
    const m = promptPw; setPromptPw(null); setErr('');
    try { await api.resetMemberPassword(m.id, np); setMsg(t('pwChanged')); }
    catch (e2) { setErr(e2.message); }
  };
  const isSelf = (m) => m.id === session.user.id;
  return (<>
    <form className="card" onSubmit={add}>
      <h3>{t('newMember')}</h3>
      <label>{t('thName')}<input value={n} onChange={(e) => setN(e.target.value)} required placeholder={t('memberNamePh')} /></label>
      <label>{t('username')}<input value={u} onChange={(e) => setU(e.target.value)} required placeholder={t('forLoginPh')} /></label>
      <label>{t('phone')}<input type="tel" value={ph} onChange={(e) => setPh(e.target.value)} placeholder={t('phonePh')} /></label>
      <label>{t('password')}<input value={p} onChange={(e) => setP(e.target.value)} required placeholder={t('tellMemberPh')} /></label>
      <button>{t('add')}</button>
      {msg && <p className="msg">{msg}</p>}
      {err && <p className="err">{err}</p>}
    </form>
    <div className="list">
      {list.map((m) => (
        <div className="row" key={m.id}>
          <div><b>{m.display_name}</b>
            {m.role === 'admin' && ' 👑'}
            {m.active === false && <span className="badge">{t('inactiveBadge')}</span>}
            {isSelf(m) && <small>{t('youSuffix')}</small>}<br />
            <small>{m.username} · {m.role === 'admin' ? t('admin') : t('member')}{m.phone ? ` · 📞 ${m.phone}` : ''}</small></div>
          <div className="btnrow">
            {(session.user.role === 'admin' || isSelf(m)) && (
              <button className="ghost sm" onClick={() => setPromptPhone(m)}>{t('phoneBtn')}</button>
            )}
            {!isSelf(m) && m.role === 'member' && m.active !== false && (
              <button className="ghost sm" onClick={() => setConfirmRole({ m, role: 'admin' })}>{t('makeAdmin')}</button>
            )}
            {!isSelf(m) && m.role === 'admin' && (
              <button className="ghost sm" onClick={() => setConfirmRole({ m, role: 'member' })}>{t('makeMember')}</button>
            )}
            {isSelf(m) && m.role === 'admin' && (
              <button className="ghost sm" onClick={() => setConfirmRole({ m, role: 'member' })}>{t('leaveRole')}</button>
            )}
            {!isSelf(m) && (
              <>
                <button className="ghost sm" onClick={() => setPromptPw(m)}>{t('pwBtn')}</button>
                {m.active === false
                  ? <button className="ghost sm" onClick={() => setConfirmActive(m)}>{t('activate')}</button>
                  : <button className="ghost sm danger" onClick={() => setConfirmActive(m)}>{t('deactivate')}</button>}
              </>
            )}
          </div>
        </div>
      ))}
    </div>
    {confirmActive && (
      <ConfirmDialog message={t(confirmActive.active === false ? 'qActivate' : 'qDeactivate', { name: confirmActive.display_name })}
        okLabel={confirmActive.active === false ? t('activate') : t('deactivate')}
        onOk={toggleActive} onCancel={() => setConfirmActive(null)} />
    )}
    {confirmRole && (
      <ConfirmDialog message={confirmRole.role === 'admin'
        ? t('qMakeAdmin', { name: confirmRole.m.display_name })
        : isSelf(confirmRole.m)
          ? t('qLeaveRole')
          : t('qDemote', { name: confirmRole.m.display_name })}
        okLabel={confirmRole.role === 'admin' ? t('makeAdmin') : t('makeMember')}
        onOk={doRole} onCancel={() => setConfirmRole(null)} />
    )}
    {promptPw && (
      <PromptDialog message={t('newPwFor', { name: promptPw.display_name })}
        placeholder={t('newPwPh')} okLabel={t('changeTo')}
        onOk={reset} onCancel={() => setPromptPw(null)} />
    )}
    {promptPhone && (
      <TextPromptDialog message={t('setPhoneFor', { name: promptPhone.display_name })}
        placeholder={t('phonePh')} okLabel={t('save')} initial={promptPhone.phone || ''}
        onOk={savePhone} onCancel={() => setPromptPhone(null)} />
    )}
  </>);
}

function AdvanceForm({ members, onDone }) {
  const { t } = useLang();
  const actives = (members || []).filter((m) => m.active !== false);
  const [mid, setMid] = useState(actives[0]?.id || '');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [msg, setMsg] = useState('');
  const go = async (e) => {
    e.preventDefault(); setMsg('');
    try {
      await api.recordAdvance(mid, Number(amount), note);
      setAmount(''); setNote(''); onDone(); setMsg(t('advanceRecorded'));
    } catch (e2) { setMsg(t('errPrefix') + e2.message); }
  };
  return (
    <form className="card" onSubmit={go}>
      <h3>{t('takeAdvance')}</h3>
      <label>{t('memberLabel')}
        <select value={mid} onChange={(e) => setMid(e.target.value)}>
          {actives.map((m) => <option key={m.id} value={m.id}>{m.display_name}</option>)}
        </select></label>
      <label>{t('amount')}<input type="number" min="1" step="any" value={amount}
        onChange={(e) => setAmount(e.target.value)} required placeholder={t('amountPh')} /></label>
      <label>{t('noteOpt')}<input value={note} onChange={(e) => setNote(e.target.value)}
        placeholder={t('notePh')} /></label>
      <button>{t('record')}</button>
      {msg && <p className="msg">{msg}</p>}
    </form>
  );
}

function MonthManager({ month, onDone, reloadKey }) {
  const { t, lang } = useLang();
  const [msg, setMsg] = useState('');
  const [rcode, setRcode] = useState('');
  const [confirmClose, setConfirmClose] = useState(false);
  const [confirmCode, setConfirmCode] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteVal, setNoteVal] = useState(month.note || '');
  const [closeFrom, setCloseFrom] = useState(() => {
    const d = new Date(api.periodStartMs(month));
    const pp = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pp(d.getMonth() + 1)}-${pp(d.getDate())}`;
  });
  const [closeTo, setCloseTo] = useState(() => localDateStr(0));
  const rangeNow = api.periodRangeLabel(
    new Date(closeFrom + 'T00:00:00').getTime(),
    new Date(closeTo + 'T00:00:00').getTime(), lang);
  const close = async () => {
    setConfirmClose(false);
    try {
      const r = await api.closePeriod({ startDate: closeFrom, endDate: closeTo });
      setMsg(t('closedMsg', { range: api.periodRangeLabel(r.startMs, r.endMs, lang) }));
      onDone();
    } catch (e) { setMsg(t('errPrefix') + e.message); }
  };
  const newCode = async () => {
    setConfirmCode(false);
    try { setRcode(await api.getRecoveryCode()); }
    catch (e) { setMsg(t('errPrefix') + e.message); }
  };
  const saveNote = async () => {
    try {
      await api.setPeriodNote(month.id, noteVal);
      setNoteOpen(false);
      onDone();
      setMsg(t('noteSaved'));
    } catch (e) { setMsg(t('errPrefix') + e.message); }
  };
  return (<>
    <div className="card">
      <h3>{api.periodDisplay(month, lang)}</h3>
      <p className="dim">{t('onlyAdminClose')}</p>
      <div className="btnrow" style={{ alignItems: 'flex-end' }}>
        <label style={{ flex: 1 }}>{t('closeFrom')}
          <input type="date" value={closeFrom} onChange={(e) => setCloseFrom(e.target.value)} /></label>
        <label style={{ flex: 1 }}>{t('closeTo')}
          <input type="date" value={closeTo} onChange={(e) => setCloseTo(e.target.value)} /></label>
      </div>
      <p className="hint">{t('closeRangeHint')}</p>
      <div className="btnrow">
        <button className="danger-btn" onClick={() => setConfirmClose(true)}>{t('closePeriod')}</button>
        <button className="ghost sm" onClick={() => { setNoteVal(month.note || ''); setNoteOpen(true); }}>
          {t('noteNameBtn')}
        </button>
      </div>
      {msg && <p className="msg">{msg}</p>}
    </div>
    {noteOpen && (
      <Modal onClose={() => setNoteOpen(false)}>
        <p className="dlgmsg">{t('periodNoteLabel')}</p>
        <input value={noteVal} onChange={(e) => setNoteVal(e.target.value)}
          placeholder={t('notePh')} autoFocus
          onKeyDown={(e) => { if (e.key === 'Enter') saveNote(); }} />
        <div className="btnrow">
          <button onClick={saveNote}>{t('save')}</button>
          <button className="ghost" onClick={() => setNoteOpen(false)}>{t('cancel')}</button>
        </div>
      </Modal>
    )}
    <div className="card">
      <h3>{t('recoveryCode')}</h3>
      <p className="dim">{t('onlyAdminRecovery')}</p>
      <button className="ghost" onClick={() => setConfirmCode(true)}>{t('newRecoveryCode')}</button>
      {rcode && <p className="bigcode">{rcode}</p>}
    </div>
    <h3>{t('oldPeriods')}</h3>
    <History reloadKey={reloadKey} admin />
    {confirmClose && (
      <ConfirmDialog message={t('qClosePeriod', { range: rangeNow })}
        okLabel={t('closePeriod')} onOk={close} onCancel={() => setConfirmClose(false)} />
    )}
    {confirmCode && (
      <ConfirmDialog message={t('qNewRecovery')}
        onOk={newCode} onCancel={() => setConfirmCode(false)} />
    )}
  </>);
}

/* ================= Member ================= */

function MemberApp({ session, onLogout }) {
  const { t, lang, fmt } = useLang();
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [tab, setTab] = useState('dash');
  useEffect(() => {
    setFailed(false);
    let dead = false;
    api.dashboard().then((d) => { if (!dead) setData(d); }).catch(() => { if (!dead) setFailed(true); });
    return () => { dead = true; };
  }, [reload]);
  const refresh = () => { setFailed(false); setReload((r) => r + 1); };
  useLiveRefresh(refresh);
  const me = data?.members.find((m) => m.id === session.user.id);
  const periodLabel = data ? api.periodDisplay(data.month, lang) : '';

  return (
    <div className="wrap">
      <Header session={session} onLogout={onLogout} onRefresh={refresh} onTitleSaved={(ct) => setData((d) => (d ? { ...d, month: { ...d.month, customTitle: ct } } : d))} reloadKey={reload} />
      <div className="tabs">
        {[['dash', t('tabDash')], ['add', t('tabAdd')], ['month', t('tabPeriod')]].map(([k, l]) => (
          <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>
        ))}
      </div>
      {failed
        ? <div className="card"><h3>{t('dataFail')}</h3>
            <p className="dim">{t('checkNet')}</p>
            <div className="btnrow">
              <button onClick={refresh}>{t('retry')}</button>
              <button className="ghost" onClick={onLogout}>{t('goLogin')}</button>
            </div></div>
        : !data ? <p className="center">{t('loading')}</p> : <>
        <h2>{periodLabel}</h2>
        {tab === 'dash' && <>
          {me && (
            <div className="stats">
              <div className="stat"><span>{t('youPaid')}</span><b>{fmt(me.paidOwn != null ? me.paidOwn : me.paid)}</b></div>
              <div className="stat"><span>{t('yourAdvance')}</span><b>{fmt(me.advance)}</b></div>
              <div className="stat"><span>{t('thTotalDep')}</span><b>{fmt((me.paidOwn != null ? me.paidOwn : me.paid) + (me.advance || 0))}</b></div>
            </div>
          )}
          <BalanceTable members={data.members} payments={data.payments || []} />
          <SettlementSection members={data.members} payments={data.payments || []} expenses={data.approvedExpenses || []}
            monthId={data.month.id} monthLabel={periodLabel} onDone={refresh} />
          <CategoryBreakdown items={data.byCategory} />
          <BazarByDate reloadKey={reload} />
        </>}
        {tab === 'add' && <>
          <ExpenseForm members={data.members} onDone={refresh} />
          <h3>{t('yourExpenses')}</h3>
          <ExpenseList items={[...(data.pending || []), ...(data.recent || [])]} />
        </>}
        {tab === 'month' && <>
          <h3>{t('oldPeriods')}</h3>
          <History reloadKey={reload} />
        </>}
      </>}
    </div>
  );
}
