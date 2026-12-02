/**
 * The Nuke (shared/nuke.ts has the player-facing rules, server/nukeScope.ts the exact table lists).
 *
 * Flow
 *  1. Purchase (socket `nuke_buy`, typed confirmation): ONE Postgres transaction inserts the `armed` nuke_events row and
 *     debits 500,000,000 chips through the wallet (guarded >= 0, keyed `nuke:<id>`). A partial UNIQUE index allows only one
 *     live nuke, so two buyers (or two instances) can never both arm one, and a refused insert charges nothing.
 *  2. Countdown: everyone gets `nuke_launch` (banner + countdown) and a system chat line. At detonation everyone gets
 *     `nuke_detonate` (explosion), then the server runs its normal graceful shutdown (every in-memory store is flushed to
 *     Postgres), marks the row `flushed` and exits so Render restarts it.
 *  3. Boot (runNukeBoot, before ANY store loads): in one transaction, copy every WIPE table into a new schema
 *     nuke_backup_<id> (row counts verified, manifest written), then TRUNCATE them and mark the row `done`. Any error rolls
 *     the whole thing back (nothing wiped), marks the row `failed` and refunds the buyer. Then the stores load an empty
 *     world, so every account is in new-player state.
 *
 * Restore (admin only): POST /api/admin/nuke/restore {snapshot, confirm: "RESTORE"} queues a restore and restarts. On boot
 * the current WIPE tables are first copied to nuke_prerestore_<id> (so a restore can itself be undone), then emptied and
 * refilled from the snapshot, all in one transaction.
 */
import { randomBytes } from 'node:crypto';
import express from 'express';
import pg from 'pg';
import type { Server, Socket } from 'socket.io';
import { adminAuthorized } from './admin.js';
import { getBank, START_CHIPS } from './casino-store.js';
import { getChatLog } from './chat.js';
import { isJailed } from './jail.js';
import { databaseUrl } from './leaderboard-store.js';
import { isQaName } from '../shared/qa.js';
import { NUKE_KEEP_TABLES, NUKE_WIPE_TABLES } from './nukeScope.js';
import { NUKE_AFTERMATH_MS, NUKE_CONFIRM_WORD, NUKE_COUNTDOWN_MS, NUKE_PRICE, nukeConfirmed, type NukeStatusView } from '../shared/nuke.js';

type Row = Record<string, unknown>;
export type Q = { query: (sql: string, args?: unknown[]) => Promise<{ rows: Row[]; rowCount?: number | null }> };
type PoolLike = Q & { connect: () => Promise<Q & { release: () => void }> };

export class NukeError extends Error {}
const keyOf = (n: string) => n.replace(/\s+/g, ' ').trim().toLowerCase();

export const NUKE_MIGRATION = [
  `CREATE TABLE IF NOT EXISTS nuke_events (
    id TEXT PRIMARY KEY, buyer_key TEXT NOT NULL, buyer_name TEXT NOT NULL, price BIGINT NOT NULL, status TEXT NOT NULL,
    armed_at BIGINT NOT NULL, detonate_at BIGINT NOT NULL, flushed_at BIGINT, snapshot_schema TEXT, snapshot JSONB,
    unclassified JSONB, wiped_at BIGINT, error TEXT, refunded BOOLEAN NOT NULL DEFAULT FALSE)`,
  // Only one live nuke at a time, across every instance.
  `CREATE UNIQUE INDEX IF NOT EXISTS nuke_events_one_live ON nuke_events ((1)) WHERE status IN ('armed', 'flushed')`,
  `CREATE TABLE IF NOT EXISTS nuke_restores (
    id TEXT PRIMARY KEY, snapshot_schema TEXT NOT NULL, status TEXT NOT NULL, requested_at BIGINT NOT NULL,
    pre_restore_schema TEXT, restored JSONB, done_at BIGINT, error TEXT)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS nuke_restores_one_pending ON nuke_restores ((1)) WHERE status = 'pending'`,
];

const SCHEMA_RE = /^nuke_(backup|prerestore)_[a-z0-9_]{1,40}$/;
const TABLE_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const qi = (name: string) => { if (!TABLE_RE.test(name)) throw new Error(`bad identifier ${name}`); return `"${name}"`; };
const qs = (schema: string) => { if (!SCHEMA_RE.test(schema)) throw new Error(`bad snapshot schema ${schema}`); return `"${schema}"`; };

/** Sortable, schema-safe id: 20261201t184500_ab12cd. */
export function nukeId(now = Date.now()): string {
  const d = new Date(now); const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}t${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}_${randomBytes(3).toString('hex')}`;
}

export async function publicTables(c: Q): Promise<Set<string>> {
  const r = await c.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'");
  return new Set(r.rows.map((x) => String(x.table_name)));
}
async function columnsOf(c: Q, schema: string, table: string): Promise<string[]> {
  const r = await c.query('SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position', [schema, table]);
  return r.rows.map((x) => String(x.column_name));
}
const count = async (c: Q, from: string) => Number((await c.query(`SELECT count(*)::bigint AS n FROM ${from}`)).rows[0]?.n ?? 0);

/** Copy `tables` (public) into a new schema with a manifest. Runs inside the caller's transaction. Returns row counts. */
export async function snapshotTables(c: Q, schema: string, tables: string[], label: string, now = Date.now()): Promise<Record<string, number>> {
  const s = qs(schema);
  await c.query(`CREATE SCHEMA ${s}`);
  await c.query(`CREATE TABLE ${s}._manifest (table_name TEXT PRIMARY KEY, row_count BIGINT NOT NULL, columns TEXT[] NOT NULL, label TEXT NOT NULL, taken_at BIGINT NOT NULL)`);
  const out: Record<string, number> = {};
  for (const t of tables) {
    await c.query(`CREATE TABLE ${s}.${qi(t)} AS TABLE public.${qi(t)}`);
    const [a, b] = [await count(c, `public.${qi(t)}`), await count(c, `${s}.${qi(t)}`)];
    if (a !== b) throw new Error(`snapshot row count mismatch on ${t}: ${a} vs ${b}`);
    await c.query(`INSERT INTO ${s}._manifest (table_name, row_count, columns, label, taken_at) VALUES ($1,$2,$3,$4,$5)`, [t, b, await columnsOf(c, 'public', t), label, now]);
    out[t] = b;
  }
  return out;
}

/** Credit the buyer back when a detonation could not run (own transaction, once per nuke). */
async function refundBuyer(c: Q, ev: Row, reason: string): Promise<boolean> {
  await c.query('BEGIN');
  try {
    const claim = await c.query("UPDATE nuke_events SET refunded = TRUE WHERE id = $1 AND status = 'failed' AND NOT refunded RETURNING buyer_key, buyer_name, price", [ev.id]);
    const r = claim.rows[0];
    if (!r) { await c.query('ROLLBACK'); return false; }
    const k = String(r.buyer_key), n = String(r.buyer_name), price = Number(r.price);
    await c.query('INSERT INTO casino_players (player_key, name, chips) VALUES ($1,$2,$3) ON CONFLICT (player_key) DO NOTHING', [k, n, START_CHIPS]);
    const bal = Number((await c.query('UPDATE casino_players SET chips = chips + $2, updated_at = now() WHERE player_key = $1 RETURNING chips', [k, price])).rows[0]?.chips);
    await c.query('INSERT INTO wallet_transactions (tx_key, player_key, name, game, amount, balance, memo) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [`nuke:refund:${String(ev.id)}`, k, n, 'nuke', price, bal, `Nuke refund: ${reason}`.slice(0, 200)]);
    await c.query('COMMIT');
    return true;
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); console.error('[nuke] refund failed:', (e as Error).message); return false; }
}

export type DetonateResult = { ok: true; id: string; schema: string; counts: Record<string, number>; unclassified: string[] } | { ok: false; id: string; error: string; refunded: boolean };

/** Snapshot + wipe in ONE transaction: the wipe can only commit together with its verified snapshot. */
export async function detonate(c: Q, ev: Row, now = Date.now()): Promise<DetonateResult> {
  const id = String(ev.id);
  const schema = `nuke_backup_${id}`;
  try {
    const present = await publicTables(c);
    const wipe = NUKE_WIPE_TABLES.filter((t) => present.has(t));
    const known = new Set<string>([...NUKE_WIPE_TABLES, ...NUKE_KEEP_TABLES]);
    const unclassified = [...present].filter((t) => !known.has(t)).sort();
    await c.query('BEGIN');
    try {
      await c.query("SET LOCAL lock_timeout = '60s'");
      const claim = await c.query("UPDATE nuke_events SET status = 'detonating' WHERE id = $1 AND status IN ('armed', 'flushed') RETURNING id", [id]);
      if (!claim.rowCount) throw new Error('nuke is no longer live');
      const counts = await snapshotTables(c, schema, wipe, `nuke ${id} by ${String(ev.buyer_name)}`, now);
      if (wipe.length) await c.query(`TRUNCATE ${wipe.map((t) => `public.${qi(t)}`).join(', ')}`);
      for (const t of wipe) if ((await count(c, `public.${qi(t)}`)) !== 0) throw new Error(`wipe left rows in ${t}`);
      if (present.has('chat_messages')) {
        await c.query('INSERT INTO chat_messages (id, name, body, created_at) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING',
          [now, '☢️ Nuke', `${String(ev.buyer_name)} nuked Chud Hub. Everyone starts fresh.`, new Date(now)]);
      }
      await c.query("UPDATE nuke_events SET status = 'done', snapshot_schema = $2, snapshot = $3, unclassified = $4, wiped_at = $5 WHERE id = $1",
        [id, schema, JSON.stringify(counts), JSON.stringify(unclassified), now]);
      await c.query('COMMIT');
      console.log(`[nuke] ${id}: snapshot ${schema} (${wipe.length} tables, ${Object.values(counts).reduce((a, b) => a + b, 0)} rows) taken, progress wiped`);
      if (unclassified.length) console.warn(`[nuke] ${id}: kept unclassified tables: ${unclassified.join(', ')}`);
      return { ok: true, id, schema, counts, unclassified };
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  } catch (e) {
    const error = (e as Error).message.slice(0, 500);
    console.error(`[nuke] ${id}: detonation aborted, nothing wiped:`, error);
    await c.query("UPDATE nuke_events SET status = 'failed', error = $2 WHERE id = $1 AND status IN ('armed', 'flushed')", [id, error]).catch(() => {});
    const refunded = await refundBuyer(c, ev, 'the server could not take a safe backup, so nothing was reset');
    return { ok: false, id, error, refunded };
  }
}

export type RestoreResult = { ok: true; id: string; pre: string; restored: Record<string, number>; skipped: string[] } | { ok: false; id: string; error: string };

/** Put a snapshot back. The current state is saved to nuke_prerestore_<id> first (same transaction). */
export async function restoreSnapshot(c: Q, req: Row, now = Date.now()): Promise<RestoreResult> {
  const id = String(req.id);
  const src = String(req.snapshot_schema);
  const pre = `nuke_prerestore_${id}`;
  try {
    const s = qs(src);
    const manifest = (await c.query(`SELECT table_name, row_count, columns FROM ${s}._manifest ORDER BY table_name`)).rows
      .map((r) => ({ table: String(r.table_name), rows: Number(r.row_count), columns: (r.columns as string[]).map(String) }));
    if (!manifest.length) throw new Error(`snapshot ${src} has an empty manifest`);
    const present = await publicTables(c);
    const current = NUKE_WIPE_TABLES.filter((t) => present.has(t));
    await c.query('BEGIN');
    try {
      await c.query("SET LOCAL lock_timeout = '60s'");
      const claim = await c.query("UPDATE nuke_restores SET status = 'restoring' WHERE id = $1 AND status = 'pending' RETURNING id", [id]);
      if (!claim.rowCount) throw new Error('restore is no longer pending');
      await snapshotTables(c, pre, current, `before restore ${id} of ${src}`, now);
      const targets = [...new Set([...current, ...manifest.filter((m) => present.has(m.table)).map((m) => m.table)])];
      if (targets.length) await c.query(`TRUNCATE ${targets.map((t) => `public.${qi(t)}`).join(', ')}`);
      const restored: Record<string, number> = {}; const skipped: string[] = [];
      for (const m of manifest) {
        if (!present.has(m.table)) { skipped.push(m.table); continue; }
        const now_cols = new Set(await columnsOf(c, 'public', m.table));
        const cols = m.columns.filter((x) => now_cols.has(x)).map(qi).join(', ');
        // Owner-only, transactional: inventory-fence and admin-credit triggers must not re-judge historical rows.
        await c.query(`ALTER TABLE public.${qi(m.table)} DISABLE TRIGGER USER`);
        await c.query(`INSERT INTO public.${qi(m.table)} (${cols}) SELECT ${cols} FROM ${s}.${qi(m.table)}`);
        await c.query(`ALTER TABLE public.${qi(m.table)} ENABLE TRIGGER USER`);
        const n = await count(c, `public.${qi(m.table)}`);
        if (n !== m.rows) throw new Error(`restore row count mismatch on ${m.table}: ${n} vs ${m.rows}`);
        restored[m.table] = n;
      }
      await c.query("UPDATE nuke_restores SET status = 'done', pre_restore_schema = $2, restored = $3, done_at = $4 WHERE id = $1", [id, pre, JSON.stringify({ restored, skipped }), now]);
      await c.query('COMMIT');
      console.log(`[nuke] restore ${id}: ${src} restored (${Object.keys(restored).length} tables), previous state saved in ${pre}`);
      return { ok: true, id, pre, restored, skipped };
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  } catch (e) {
    const error = (e as Error).message.slice(0, 500);
    console.error(`[nuke] restore ${id} failed, nothing changed:`, error);
    await c.query("UPDATE nuke_restores SET status = 'failed', error = $2 WHERE id = $1 AND status = 'pending'", [id, error]).catch(() => {});
    return { ok: false, id, error };
  }
}

/** Wait (bounded) for the previous process to flush before snapshotting; returns the row to detonate, if any. */
export async function pendingNuke(c: Q, opts: { now?: () => number; sleep?: (ms: number) => Promise<void>; graceMs?: number } = {}): Promise<Row | null> {
  const now = opts.now ?? Date.now; const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const read = async () => (await c.query("SELECT * FROM nuke_events WHERE status IN ('armed', 'flushed') ORDER BY armed_at LIMIT 1")).rows[0] ?? null;
  let row = await read();
  if (!row) return null;
  const deadline = Number(row.detonate_at) + (opts.graceMs ?? 90_000);
  while (row && row.status === 'armed' && now() < deadline) {
    console.log(`[nuke] ${String(row.id)} is armed; waiting for the previous server to save and hand over`);
    await sleep(2_000); row = await read();
  }
  return row;
}

/** Boot step: runs before any store loads. Never throws (a failure leaves the database untouched and boot continues). */
export async function runNukeBoot(url = databaseUrl(), opts: Parameters<typeof pendingNuke>[1] = {}): Promise<void> {
  if (!url) return;
  const pool = new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 10_000 });
  pool.on('error', (e) => console.error('[nuke] boot pool error:', e.message));
  try {
    const c = await pool.connect();
    try {
      for (const sql of NUKE_MIGRATION) await c.query(sql);
      await c.query("SELECT pg_advisory_lock(hashtext('chud:nuke'))");
      try {
        const ev = await pendingNuke(c, opts);
        if (ev) await detonate(c, ev);
        const rq = (await c.query("SELECT * FROM nuke_restores WHERE status = 'pending' ORDER BY requested_at LIMIT 1")).rows[0];
        if (rq) await restoreSnapshot(c, rq);
      } finally { await c.query("SELECT pg_advisory_unlock(hashtext('chud:nuke'))").catch(() => {}); }
    } finally { c.release(); }
  } catch (e) { console.error('[nuke] boot step failed (database untouched):', (e as Error).message); }
  finally { await pool.end().catch(() => {}); }
}

interface Live { id: string; key: string; by: string; armedAt: number; detonateAt: number }

export class NukeSilo {
  live: Live | null = null;
  last: { id: string; by: string; at: number } | null = null;
  private busy = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  onLaunch: (l: Live) => void = () => {};
  onDetonate: (l: Live) => void = () => {};
  constructor(private readonly pool: PoolLike | null, private readonly clock = () => Date.now(), private readonly countdownMs = NUKE_COUNTDOWN_MS) {}

  async init() {
    if (!this.pool) return;
    for (const sql of NUKE_MIGRATION) await this.pool.query(sql);
    const l = (await this.pool.query("SELECT id, buyer_name, wiped_at FROM nuke_events WHERE status = 'done' ORDER BY wiped_at DESC LIMIT 1")).rows[0];
    if (l) this.last = { id: String(l.id), by: String(l.buyer_name), at: Number(l.wiped_at) };
    // An admin restore after the latest wipe brought progress back: stop telling players it was reset.
    const rs = (await this.pool.query("SELECT max(done_at) AS at FROM nuke_restores WHERE status = 'done'")).rows[0];
    if (this.last && rs?.at != null && Number(rs.at) > this.last.at) this.last = null;
    const a = (await this.pool.query("SELECT * FROM nuke_events WHERE status IN ('armed', 'flushed') LIMIT 1")).rows[0];
    if (a) this.arm({ id: String(a.id), key: String(a.buyer_key), by: String(a.buyer_name), armedAt: Number(a.armed_at), detonateAt: Number(a.detonate_at) });
  }
  enabled() { return process.env.NUKE_DISABLED !== '1'; }
  status(): NukeStatusView {
    const now = this.clock();
    const last = this.last && now - this.last.at < NUKE_AFTERMATH_MS ? this.last : null;
    return { live: this.live ? { id: this.live.id, by: this.live.by, armedAt: this.live.armedAt, detonateAt: this.live.detonateAt } : null, last, price: NUKE_PRICE, enabled: this.enabled(), now };
  }
  private arm(l: Live) {
    this.live = l;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.onDetonate(l), Math.max(0, l.detonateAt - this.clock()));
    this.timer.unref?.();
  }
  stop() { if (this.timer) clearTimeout(this.timer); this.timer = null; }

  async buy(name: string, typed: unknown) {
    if (!this.enabled()) throw new NukeError('The nuke is offline right now.');
    if (!nukeConfirmed(typed)) throw new NukeError(`Type ${NUKE_CONFIRM_WORD} to confirm.`);
    if (!this.pool) throw new NukeError('The nuke needs the live database. Try again later.');
    if (isQaName(name) || /^(qa-bot-|bot[-_ ]|cpu[-_ ])/i.test(name.trim())) throw new NukeError("QA and bot accounts can't buy the nuke.");
    if (isJailed(name)) throw new NukeError("You can't buy the nuke from jail.");
    if (this.live || this.busy) throw new NukeError('A nuke is already in the air.');
    this.busy = true;
    try {
      const bank = getBank();
      if (!bank.canAfford(name, NUKE_PRICE)) throw new NukeError(`Not enough chips. The nuke costs ${NUKE_PRICE.toLocaleString('en-US')}.`);
      const at = this.clock(); const id = nukeId(at); const k = keyOf(name); const by = name.trim();
      const l: Live = { id, key: k, by, armedAt: at, detonateAt: at + this.countdownMs };
      const w = bank.transferAtomic([{ name, amount: -NUKE_PRICE, key: `nuke:${id}`, game: 'nuke', memo: 'Bought the Nuke' }]);
      const pool = this.pool;
      const run = async () => {
        await w.after; const cl = await pool.connect();
        try {
          await cl.query('BEGIN');
          await cl.query("INSERT INTO nuke_events (id, buyer_key, buyer_name, price, status, armed_at, detonate_at) VALUES ($1,$2,$3,$4,'armed',$5,$6)", [id, k, by, NUKE_PRICE, at, l.detonateAt]);
          for (const s of w.stmts) await cl.query(s.sql, s.args);
          await cl.query('COMMIT');
        } catch (e) { await cl.query('ROLLBACK').catch(() => {}); throw e; } finally { cl.release(); }
      };
      const p = run(); w.bind(p);
      try { await p; } catch (e) {
        w.revert();
        const m = (e as Error).message ?? '';
        if (/nuke_events_one_live|duplicate key/i.test(m)) throw new NukeError('A nuke is already in the air.');
        throw new NukeError(/chips|balance|null value/i.test(m) ? 'Not enough chips.' : 'Purchase failed. Nothing was charged.');
      }
      this.arm(l);
      console.log(`[nuke] ${id} armed by ${by}; detonation at ${new Date(l.detonateAt).toISOString()}`);
      this.onLaunch(l);
      return { id, price: NUKE_PRICE, detonateAt: l.detonateAt, chips: bank.account(name).chips };
    } finally { this.busy = false; }
  }

  /** Called at the end of graceful shutdown, after every store saved: the next boot may now snapshot + wipe. */
  async markFlushed(): Promise<boolean> {
    if (!this.pool || !this.live) return false;
    const r = await this.pool.query("UPDATE nuke_events SET status = 'flushed', flushed_at = $2 WHERE id = $1 AND status = 'armed'", [this.live.id, this.clock()]);
    return !!r.rowCount;
  }
}

let silo: NukeSilo | null = null;
let io: Server | null = null;
let restart: (() => void) | null = null;
export const getNuke = () => silo;
export function setNuke(s: NukeSilo | null) { silo = s; if (s) wire(s); }
/** index.ts hands in its graceful shutdown (flush every store, then exit so the platform restarts the process). */
export function setNukeRestart(fn: (() => void) | null) { restart = fn; }
/** Shutdown hook: mark a live nuke as safe to detonate on the next boot (no-op otherwise). */
export async function nukeAfterFlush(): Promise<void> { await silo?.markFlushed(); }

function wire(s: NukeSilo) {
  s.onLaunch = (l) => {
    const text = `${l.by} bought the NUKE. Everyone's progress resets in ${Math.round((l.detonateAt - l.armedAt) / 1000)} seconds.`;
    const chat = getChatLog();
    const msg = chat?.postSystem ? chat.postSystem('☢️ Nuke', text, l.armedAt) : null;
    if (msg) io?.emit('chat_msg', msg);
    io?.emit('nuke_launch', { id: l.id, by: l.by, armedAt: l.armedAt, detonateAt: l.detonateAt, now: Date.now() });
  };
  s.onDetonate = (l) => {
    console.log(`[nuke] ${l.id} detonating: saving every store, then restarting to wipe`);
    io?.emit('nuke_detonate', { id: l.id, by: l.by, at: Date.now() });
    // Let the explosion start on every screen, then save + restart. The next boot snapshots and wipes.
    setTimeout(() => { if (restart) restart(); else console.error('[nuke] no restart hook; the wipe runs on the next restart'); }, 4_000).unref?.();
  };
}

export async function initNuke(): Promise<void> {
  const url = databaseUrl();
  if (!url) { setNuke(new NukeSilo(null)); return; }
  const pool = new pg.Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 10_000 });
  pool.on('error', (e) => console.error('[nuke] pool error:', e.message));
  const s = new NukeSilo(pool as unknown as PoolLike);
  try { await s.init(); } catch (e) { console.error('[nuke] init failed:', (e as Error).message); }
  setNuke(s);
}

type Ack = (r: { ok: boolean; error?: string; [k: string]: unknown }) => void;
export function registerNuke(server: Server, socket: Socket): void {
  io = server;
  const nameOf = () => (socket.data as { account?: { name: string } }).account?.name ?? null;
  socket.on('nuke_status', (_p: unknown, ack?: Ack) => { ack?.({ ok: true, ...(silo?.status() ?? { live: null, last: null, price: NUKE_PRICE, enabled: false, now: Date.now() }) }); });
  socket.on('nuke_buy', async (payload: unknown, ack?: Ack) => {
    try {
      const n = nameOf(); if (!n) throw new NukeError('Sign in first.');
      if (!silo) throw new NukeError('Opening up. Try again in a moment.');
      const b = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
      ack?.({ ok: true, ...(await silo.buy(n, b.confirm)) });
    } catch (e) {
      ack?.({ ok: false, error: e instanceof NukeError || /^(Not enough chips\.|Wallet temporarily unavailable\.)$/.test((e as Error).message) ? (e as Error).message : 'Something went wrong.' });
    }
  });
}

/** Admin: list nukes/snapshots, queue a restore. Bearer ADMIN_GRANT_TOKEN. */
export function nukeAdminRouter(): express.Router {
  const r = express.Router();
  const db = () => { const u = databaseUrl(); return u ? new pg.Pool({ connectionString: u, max: 1, connectionTimeoutMillis: 10_000 }) : null; };
  r.get('/api/admin/nuke', async (req, res) => {
    if (!adminAuthorized(req.get('authorization'))) return res.status(401).json({ ok: false, error: 'Unauthorized.' });
    const p = db(); if (!p) return res.status(503).json({ ok: false, error: 'No database.' });
    try {
      const events = (await p.query('SELECT id, buyer_name, price, status, armed_at, detonate_at, flushed_at, snapshot_schema, wiped_at, error, refunded, unclassified FROM nuke_events ORDER BY armed_at DESC LIMIT 50')).rows;
      const restores = (await p.query('SELECT * FROM nuke_restores ORDER BY requested_at DESC LIMIT 50')).rows;
      const schemas = (await p.query("SELECT nspname AS schema FROM pg_namespace WHERE nspname LIKE 'nuke\\_%' ORDER BY nspname DESC")).rows.map((x) => String(x.schema));
      res.json({ ok: true, events, restores, snapshots: schemas });
    } catch (e) { res.status(503).json({ ok: false, error: (e as Error).message }); } finally { await p.end().catch(() => {}); }
  });
  r.post('/api/admin/nuke/restore', express.json({ limit: '4kb' }), async (req, res) => {
    if (!adminAuthorized(req.get('authorization'))) return res.status(401).json({ ok: false, error: 'Unauthorized.' });
    const { snapshot, confirm } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof snapshot !== 'string' || !SCHEMA_RE.test(snapshot)) return res.status(400).json({ ok: false, error: 'snapshot must be a nuke_backup_* or nuke_prerestore_* schema name.' });
    if (confirm !== 'RESTORE') return res.status(400).json({ ok: false, error: 'Send confirm: "RESTORE". Every player\'s progress is replaced by the snapshot; the current state is saved first.' });
    if (silo?.live) return res.status(409).json({ ok: false, error: 'A nuke is in the air; restore after it lands.' });
    const p = db(); if (!p) return res.status(503).json({ ok: false, error: 'No database.' });
    try {
      const ok = (await p.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [snapshot])).rows.length && (await p.query(`SELECT count(*)::int AS n FROM "${snapshot}"._manifest`)).rows[0]?.n > 0;
      if (!ok) return res.status(404).json({ ok: false, error: 'No such snapshot.' });
      const id = nukeId();
      await p.query("INSERT INTO nuke_restores (id, snapshot_schema, status, requested_at) VALUES ($1,$2,'pending',$3)", [id, snapshot, Date.now()]);
      console.log(`[nuke] restore ${id} of ${snapshot} queued from ${req.ip ?? '?'}; restarting`);
      res.json({ ok: true, id, snapshot, note: 'The server saves, restarts and restores on boot. Check GET /api/admin/nuke for the result.' });
      setTimeout(() => { if (restart) restart(); }, 1_000).unref?.();
    } catch (e) {
      const m = (e as Error).message;
      res.status(/nuke_restores_one_pending|duplicate/.test(m) ? 409 : 503).json({ ok: false, error: /nuke_restores_one_pending|duplicate/.test(m) ? 'A restore is already queued.' : m });
    } finally { await p.end().catch(() => {}); }
  });
  return r;
}
