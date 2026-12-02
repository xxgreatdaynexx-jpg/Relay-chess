import { useEffect, useRef, useState } from 'react';
import { request, socket } from '@/lib/net';
import { NUKE_CONFIRM_WORD, NUKE_KEEPS, NUKE_PRICE, NUKE_RESETS, type NukeStatusView } from '../../../shared/nuke';

const fmt = (n: number) => n.toLocaleString('en-US');
const SEEN_KEY = 'chud-nuke-seen';
type Live = { id: string; by: string; detonateAt: number; skew: number };
type Boom = { id: string; by: string };

async function nukeStatus(): Promise<NukeStatusView | null> {
  const r = (await request('nuke_status')) as { ok: boolean } & Partial<NukeStatusView>;
  return r.ok ? (r as NukeStatusView) : null;
}

/** Prestige Desk tab: the 500M nuke, with a typed confirmation. */
export function NukeShop({ chips, signedIn, onBought }: { chips: number | null; signedIn: boolean; onBought?: () => void }) {
  const [status, setStatus] = useState<NukeStatusView | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    const load = () => void nukeStatus().then(setStatus);
    load(); socket.on('nuke_launch', load); socket.on('nuke_detonate', load);
    return () => { socket.off('nuke_launch', load); socket.off('nuke_detonate', load); };
  }, []);
  const short = chips != null && chips < NUKE_PRICE;
  const live = status?.live ?? null;
  const ready = typed.trim() === NUKE_CONFIRM_WORD;
  const launch = async () => {
    if (!ready || busy) return;
    setBusy(true); setMsg(null);
    const r = (await request('nuke_buy', { confirm: typed })) as { ok: boolean; error?: string };
    setBusy(false);
    if (r.ok) { setConfirming(false); setTyped(''); setMsg('☢️ Launched. Brace for impact.'); onBought?.(); }
    else setMsg(r.error ?? 'Something went wrong.');
    void nukeStatus().then(setStatus);
  };
  return (
    <div className="prestige-body nuke-shop" data-testid="nuke-shop">
      <div className="nuke-card">
        <div className="nuke-trefoil" aria-hidden>☢️</div>
        <div className="nuke-card-text">
          <b>The Nuke</b>
          <small>Deletes the game. Every player's progress, including yours, is wiped and everyone restarts as a brand-new player. The whole server sees who did it.</small>
        </div>
        <div className="nuke-price">🪙 {fmt(NUKE_PRICE)}</div>
      </div>
      <div className="nuke-lists">
        <div><h5>Resets for everyone</h5><ul>{NUKE_RESETS.map((t) => <li key={t}>{t}</li>)}</ul></div>
        <div><h5>Stays</h5><ul>{NUKE_KEEPS.map((t) => <li key={t}>{t}</li>)}</ul></div>
      </div>
      {live
        ? <p className="nuke-live" data-testid="nuke-live">☢️ {live.by}'s nuke is already in the air.</p>
        : <button type="button" className="nuke-arm" data-testid="nuke-arm" disabled={!signedIn || busy || short || status?.enabled === false} onClick={() => { setConfirming(true); setMsg(null); }}>
            {!signedIn ? 'Sign in' : status?.enabled === false ? 'Offline' : short ? `Need 🪙 ${fmt(NUKE_PRICE)}` : 'Buy the Nuke…'}
          </button>}
      {confirming && !live && (
        <div className="nuke-confirm" role="alertdialog" aria-labelledby="nuke-confirm-title" data-testid="nuke-confirm">
          <h4 id="nuke-confirm-title">☢️ This deletes everyone's progress</h4>
          <p>You pay <b>🪙 {fmt(NUKE_PRICE)}</b> and in 20 seconds <b>every player's chips, homes, businesses, items and stats are wiped</b>, yours included. Everyone starts over as a new player. Once launched it can't be called back.</p>
          <label className="nuke-type"><span>Type <b>{NUKE_CONFIRM_WORD}</b> to confirm</span>
            <input value={typed} autoFocus autoComplete="off" spellCheck={false} placeholder={NUKE_CONFIRM_WORD} onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void launch(); }} data-testid="nuke-confirm-input" />
          </label>
          <div className="nuke-confirm-actions">
            <button type="button" onClick={() => { setConfirming(false); setTyped(''); }} disabled={busy}>Cancel</button>
            <button type="button" className="nuke-launch" disabled={!ready || busy} onClick={() => void launch()} data-testid="nuke-launch">☢️ Launch for 🪙 {fmt(NUKE_PRICE)}</button>
          </div>
        </div>
      )}
      {msg && <small role="status" data-testid="nuke-msg">{msg}</small>}
    </div>
  );
}

/** Global: countdown banner for everyone, the explosion, and the "world was reset" notice after the restart. */
export function NukeHost() {
  const [live, setLive] = useState<Live | null>(null);
  const [boom, setBoom] = useState<Boom | null>(null);
  const [after, setAfter] = useState<Boom | null>(null);
  const [, tick] = useState(0);
  const booming = useRef(false);
  useEffect(() => {
    const sync = () => void nukeStatus().then((r) => {
      if (!r) return;
      setLive(r.live ? { id: r.live.id, by: r.live.by, detonateAt: r.live.detonateAt, skew: Date.now() - r.now } : null);
      let seen: string | null = null; try { seen = localStorage.getItem(SEEN_KEY); } catch { /* blocked */ }
      if (r.last && seen !== r.last.id) {
        // We watched it go off and the server is back with a fresh world: reload so every panel starts clean.
        if (booming.current) { window.location.reload(); return; }
        setAfter({ id: r.last.id, by: r.last.by });
      }
    });
    const onLaunch = (e: { id: string; by: string; detonateAt: number; now: number }) => setLive({ id: e.id, by: e.by, detonateAt: e.detonateAt, skew: Date.now() - e.now });
    const onBoom = (e: { id: string; by: string }) => { booming.current = true; setLive(null); setBoom({ id: e.id, by: e.by }); };
    socket.on('nuke_launch', onLaunch); socket.on('nuke_detonate', onBoom); socket.on('connect', sync);
    sync();
    const t = window.setInterval(() => tick((n) => n + 1), 250);
    return () => { socket.off('nuke_launch', onLaunch); socket.off('nuke_detonate', onBoom); socket.off('connect', sync); window.clearInterval(t); };
  }, []);

  if (boom) {
    return (
      <div className="nuke-boom" data-testid="nuke-boom" role="alert">
        <div className="nuke-flash" />
        <div className="nuke-ring" />
        <div className="nuke-ring nuke-ring-2" />
        <div className="nuke-mushroom"><div className="nuke-cap" /><div className="nuke-stem" /><div className="nuke-base" /></div>
        <div className="nuke-boom-text">
          <b>☢️ {boom.by} NUKED CHUD HUB</b>
          <small>Every player's progress is being wiped. The city restarts in a moment; this page reloads by itself.</small>
          <span className="nuke-rebuild"><i />Rebuilding the world…</span>
        </div>
      </div>
    );
  }
  if (live) {
    const left = Math.max(0, Math.ceil((live.detonateAt - (Date.now() - live.skew)) / 1000));
    return (
      <>
        <div className="nuke-vignette" aria-hidden />
        <div className="nuke-banner" role="alert" data-testid="nuke-banner">
          <span className="nuke-banner-icon">☢️</span>
          <div><b>NUKE INCOMING</b><small>{live.by} bought the nuke. Everyone's progress resets in</small></div>
          <span className="nuke-count" data-testid="nuke-count">{left}s</span>
        </div>
      </>
    );
  }
  if (after) {
    return (
      <div className="nuke-after" role="status" data-testid="nuke-after">
        <span>☢️</span>
        <div><b>{after.by} nuked Chud Hub</b><small>Everyone's progress was reset. You're starting fresh with new-player chips. Your account and settings are safe.</small></div>
        <button type="button" onClick={() => { try { localStorage.setItem(SEEN_KEY, after.id); } catch { /* blocked */ } setAfter(null); }}>Start over</button>
      </div>
    );
  }
  return null;
}
