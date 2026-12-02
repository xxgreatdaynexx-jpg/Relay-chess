// The Nuke: scope lists, snapshot + wipe (one transaction), failure refund, restore, and the purchase guards.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { getBank, resetBank } from '../server/casino-store';
import { NUKE_KEEP_TABLES, NUKE_WIPE_TABLES } from '../server/nukeScope';
import { NUKE_MIGRATION, NukeSilo, detonate, nukeId, pendingNuke, restoreSnapshot, type Q } from '../server/nuke';
import { NUKE_PRICE, nukeConfirmed } from '../shared/nuke';

function adapter(db: PGlite) {
  const q: Q & { connect: () => Promise<Q & { release: () => void }> } = {
    query: async (sql: string, args?: unknown[]) => { const r = await db.query(sql, (args ?? []) as unknown[]); return { rows: r.rows as Record<string, unknown>[], rowCount: r.affectedRows ?? r.rows.length }; },
    connect: async () => ({ query: q.query, release: () => {} }),
  };
  return q;
}

async function world() {
  const db = new PGlite(); const c = adapter(db);
  for (const sql of NUKE_MIGRATION) await c.query(sql);
  // A slice of the real schema: wallet, a fenced inventory table with a statement trigger, a keep table or two, chat.
  await db.exec(`
    CREATE TABLE players (player_key TEXT PRIMARY KEY, name TEXT NOT NULL, password_hash TEXT NOT NULL);
    CREATE TABLE casino_players (player_key TEXT PRIMARY KEY, name TEXT NOT NULL, chips BIGINT NOT NULL DEFAULT 1000, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE wallet_transactions (id BIGSERIAL PRIMARY KEY, tx_key TEXT UNIQUE, player_key TEXT NOT NULL, name TEXT NOT NULL, game TEXT NOT NULL, amount BIGINT NOT NULL, balance BIGINT NOT NULL, memo TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE mine_items (player_key TEXT NOT NULL, item TEXT NOT NULL, qty BIGINT NOT NULL);
    CREATE TABLE properties (id TEXT PRIMARY KEY, owner_key TEXT, owner_name TEXT, price BIGINT);
    CREATE TABLE city_treasury (id TEXT PRIMARY KEY, balance BIGINT NOT NULL);
    CREATE TABLE chat_messages (id BIGINT PRIMARY KEY, name TEXT NOT NULL, body TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL);
    CREATE TABLE mystery_new_feature (k TEXT);
    CREATE FUNCTION fence_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'inventory fenced'; END $$;
    CREATE TRIGGER fence_mine_items BEFORE INSERT OR UPDATE OR DELETE ON mine_items FOR EACH STATEMENT EXECUTE FUNCTION fence_fn();
    INSERT INTO players VALUES ('alice','Alice','h1'), ('bob','Bob','h2');
    INSERT INTO casino_players (player_key, name, chips) VALUES ('alice','Alice', 100), ('bob','Bob', 48250000);
    INSERT INTO wallet_transactions (tx_key, player_key, name, game, amount, balance) VALUES ('nuke:x','alice','Alice','nuke',-${NUKE_PRICE},100), (NULL,'bob','Bob','casino',5,48250000);
    INSERT INTO properties VALUES ('lot1','bob','Bob',90000);
    INSERT INTO city_treasury VALUES ('main', 777);
    INSERT INTO mystery_new_feature VALUES ('kept');
  `);
  // Inventory rows predate the fence (the trigger blocks new writes, like a fence held by another process).
  await db.exec(`ALTER TABLE mine_items DISABLE TRIGGER fence_mine_items; INSERT INTO mine_items VALUES ('bob','iron',40); ALTER TABLE mine_items ENABLE TRIGGER fence_mine_items;`);
  return { db, c };
}
const arm = (c: Q, id: string, status = 'flushed') => c.query("INSERT INTO nuke_events (id, buyer_key, buyer_name, price, status, armed_at, detonate_at) VALUES ($1,'alice','Alice',$2,$3,1,2)", [id, NUKE_PRICE, status]);
const n = async (c: Q, sql: string) => Number((await c.query(sql)).rows[0]?.n);

describe('nuke scope', () => {
  it('classifies every table the server creates exactly once', () => {
    const wipe = new Set<string>(NUKE_WIPE_TABLES); const keep = new Set<string>(NUKE_KEEP_TABLES);
    expect([...wipe].filter((t) => keep.has(t))).toEqual([]);
    expect(wipe.size).toBe(NUKE_WIPE_TABLES.length); expect(keep.size).toBe(NUKE_KEEP_TABLES.length);
    const dir = path.join(__dirname, '..', 'server');
    const created = new Set<string>();
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts'))) {
      for (const m of readFileSync(path.join(dir, f), 'utf8').matchAll(/CREATE TABLE (?:IF NOT EXISTS )?([a-z_0-9]+)/g)) created.add(m[1]!);
    }
    for (const t of ['leaderboard', 'checkers_leaderboard', 'conquest_leaderboard']) created.add(t); // created through a table-name parameter
    const missing = [...created].filter((t) => !wipe.has(t) && !keep.has(t)).sort();
    expect(missing).toEqual([]);
    for (const t of ['players', 'player_sessions', 'player_settings', 'change_requests', 'chat_messages', 'nuke_events', 'nuke_restores', 'inv_fence', 'loc_migrations', 'mayor_bills']) expect(keep.has(t)).toBe(true);
    for (const t of ['casino_players', 'wallet_transactions', 'properties', 'inventory_items', 'factory_v2', 'mine_items', 'stock_holdings']) expect(wipe.has(t)).toBe(true);
  });
  it('needs the exact word', () => {
    expect(nukeConfirmed('NUKE')).toBe(true); expect(nukeConfirmed('  NUKE ')).toBe(true);
    for (const x of ['nuke', 'NUK', 'NUKE!', '', null, 5]) expect(nukeConfirmed(x)).toBe(false);
    expect(nukeId(Date.UTC(2026, 11, 1, 18, 45, 0))).toMatch(/^20261201t184500_[0-9a-f]{6}$/);
  });
});

describe('detonation (snapshot + wipe)', () => {
  it('copies every wipe table to a backup schema, then empties them; keeps accounts, civic, chat and unknown tables', async () => {
    const { c } = await world(); const id = '20261201t000000_aaaaaa'; await arm(c, id);
    const r = await detonate(c, (await c.query('SELECT * FROM nuke_events')).rows[0]!, 1_000);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.schema).toBe(`nuke_backup_${id}`);
    expect(r.counts).toEqual({ casino_players: 2, wallet_transactions: 2, properties: 1, mine_items: 1 });
    expect(r.unclassified).toEqual(['mystery_new_feature']);
    for (const t of ['casino_players', 'wallet_transactions', 'properties', 'mine_items']) expect(await n(c, `SELECT count(*)::int AS n FROM public.${t}`)).toBe(0);
    expect(await n(c, 'SELECT count(*)::int AS n FROM players')).toBe(2);
    expect(await n(c, "SELECT balance::int AS n FROM city_treasury WHERE id = 'main'")).toBe(777);
    expect(await n(c, 'SELECT count(*)::int AS n FROM mystery_new_feature')).toBe(1);
    expect(await n(c, `SELECT chips::int AS n FROM "nuke_backup_${id}".casino_players WHERE player_key = 'bob'`)).toBe(48_250_000);
    expect(await n(c, `SELECT count(*)::int AS n FROM "nuke_backup_${id}"._manifest`)).toBe(4);
    const ev = (await c.query('SELECT status, snapshot_schema, refunded FROM nuke_events')).rows[0]!;
    expect(ev).toMatchObject({ status: 'done', snapshot_schema: `nuke_backup_${id}`, refunded: false });
    expect((await c.query('SELECT body FROM chat_messages')).rows[0]?.body).toMatch(/Alice nuked Chud Hub/);
    const s = new NukeSilo(c as never, () => 5_000); await s.init();
    expect(s.status().last).toMatchObject({ id, by: 'Alice' });
  });

  it('wipes nothing and refunds the buyer once when the snapshot cannot be taken', async () => {
    const { c } = await world(); const id = '20261201t000000_bbbbbb'; await arm(c, id);
    await c.query(`CREATE SCHEMA "nuke_backup_${id}"`); // the snapshot's CREATE SCHEMA fails
    const ev = (await c.query('SELECT * FROM nuke_events')).rows[0]!;
    const r = await detonate(c, ev);
    expect(r).toMatchObject({ ok: false, refunded: true });
    expect(await n(c, 'SELECT count(*)::int AS n FROM properties')).toBe(1);
    expect(await n(c, 'SELECT count(*)::int AS n FROM mine_items')).toBe(1);
    expect(await n(c, "SELECT chips::bigint AS n FROM casino_players WHERE player_key = 'alice'")).toBe(100 + NUKE_PRICE);
    expect((await c.query("SELECT status FROM nuke_events")).rows[0]?.status).toBe('failed');
    expect(await n(c, `SELECT count(*)::int AS n FROM wallet_transactions WHERE tx_key = 'nuke:refund:${id}'`)).toBe(1);
    // A second boot never refunds twice and never re-runs a failed nuke.
    expect(await pendingNuke(c)).toBeNull();
    const again = await detonate(c, ev);
    expect(again).toMatchObject({ ok: false, refunded: false });
    expect(await n(c, "SELECT chips::bigint AS n FROM casino_players WHERE player_key = 'alice'")).toBe(100 + NUKE_PRICE);
  });

  it('waits (bounded) for the previous server to flush an armed nuke', async () => {
    const { c } = await world(); await arm(c, '20261201t000000_cccccc', 'armed');
    let t = 0; let slept = 0;
    const row = await pendingNuke(c, { now: () => t, sleep: async (ms) => { slept += ms; t += ms; if (t >= 4_000) await c.query("UPDATE nuke_events SET status = 'flushed'"); }, graceMs: 60_000 });
    expect(row?.status).toBe('flushed'); expect(slept).toBe(4_000);
    await c.query("UPDATE nuke_events SET status = 'armed'");
    let t2 = 0;
    const row2 = await pendingNuke(c, { now: () => t2, sleep: async (ms) => { t2 += ms; }, graceMs: 10_000 });
    expect(row2?.status).toBe('armed'); expect(t2).toBeGreaterThanOrEqual(10_000); // crashed server: detonate anyway after the grace period
  });
});

describe('restore', () => {
  it('puts the snapshot back (through fence triggers) and saves the post-nuke state first', async () => {
    const { c } = await world(); const id = '20261201t000000_dddddd'; await arm(c, id);
    const r = await detonate(c, (await c.query('SELECT * FROM nuke_events')).rows[0]!);
    expect(r.ok).toBe(true);
    await c.query("INSERT INTO casino_players (player_key, name, chips) VALUES ('carol','Carol',1000)"); // post-nuke progress
    await c.query("INSERT INTO nuke_restores (id, snapshot_schema, status, requested_at) VALUES ('r1', $1, 'pending', 5)", [`nuke_backup_${id}`]);
    const rr = await restoreSnapshot(c, (await c.query('SELECT * FROM nuke_restores')).rows[0]!);
    expect(rr.ok).toBe(true);
    expect((await c.query('SELECT player_key, chips::bigint AS chips FROM casino_players ORDER BY player_key')).rows).toEqual([{ player_key: 'alice', chips: 100 }, { player_key: 'bob', chips: 48_250_000 }]);
    expect(await n(c, 'SELECT qty::int AS n FROM mine_items')).toBe(40);
    expect(await n(c, 'SELECT count(*)::int AS n FROM wallet_transactions')).toBe(2);
    expect(await n(c, `SELECT count(*)::int AS n FROM "nuke_prerestore_r1".casino_players WHERE player_key = 'carol'`)).toBe(1);
    await expect(c.query("INSERT INTO mine_items VALUES ('x','y',1)")).rejects.toThrow(/fenced/); // trigger is back on
    expect((await c.query('SELECT status FROM nuke_restores')).rows[0]?.status).toBe('done');
    const s = new NukeSilo(c as never, () => Date.now()); await s.init();
    expect(s.status().last).toBeNull(); // restored: no "everyone was reset" banner
  });

  it('a bad snapshot changes nothing', async () => {
    const { c } = await world();
    await c.query("INSERT INTO nuke_restores (id, snapshot_schema, status, requested_at) VALUES ('r2', 'nuke_backup_nope', 'pending', 5)");
    const rr = await restoreSnapshot(c, (await c.query('SELECT * FROM nuke_restores')).rows[0]!);
    expect(rr.ok).toBe(false);
    expect(await n(c, 'SELECT count(*)::int AS n FROM casino_players')).toBe(2);
    expect((await c.query('SELECT status FROM nuke_restores')).rows[0]?.status).toBe('failed');
  });
});

describe('buying the nuke', () => {
  let silos: NukeSilo[] = [];
  beforeEach(() => { resetBank(); });
  afterEach(() => { for (const s of silos) s.stop(); silos = []; });
  const fund = (name: string, amt: number) => getBank().transfer(name, amt, { key: `fund:${name}:${Math.random()}`, game: 'admin' });

  it('refuses without the typed word, without the chips, or for QA/bot accounts; charges nothing', async () => {
    const { c } = await world(); const s = new NukeSilo(c as never); silos.push(s); await s.init();
    fund('Rich', NUKE_PRICE);
    await expect(s.buy('Rich', 'nuke')).rejects.toThrow(/Type NUKE/);
    await expect(s.buy('Broke', 'NUKE')).rejects.toThrow(/Not enough chips/);
    fund('qa-tester', NUKE_PRICE);
    await expect(s.buy('qa-tester', 'NUKE')).rejects.toThrow(/QA and bot/);
    expect(getBank().account('Rich').chips).toBe(1000 + NUKE_PRICE);
    expect(await n(c, 'SELECT count(*)::int AS n FROM nuke_events')).toBe(0);
    expect(s.live).toBeNull();
  });

  it('charges exactly 500M once, arms one nuke, and refuses a second buyer (same or another instance)', async () => {
    const { c } = await world();
    const a = new NukeSilo(c as never, () => 1_000, 20_000); const b = new NukeSilo(c as never, () => 1_000, 20_000); silos.push(a, b);
    await a.init(); await b.init();
    let launched = 0; a.onLaunch = () => { launched++; };
    fund('Rich', NUKE_PRICE + 5); fund('Other', NUKE_PRICE);
    const [r1, r2] = await Promise.allSettled([a.buy('Rich', 'NUKE'), a.buy('Rich', 'NUKE')]);
    expect([r1.status, r2.status].sort()).toEqual(['fulfilled', 'rejected']);
    expect(getBank().account('Rich').chips).toBe(1000 + 5);
    expect(launched).toBe(1);
    expect(a.status().live?.by).toBe('Rich');
    expect(a.status().live?.detonateAt).toBe(21_000);
    await expect(b.buy('Other', 'NUKE')).rejects.toThrow(/already in the air/); // DB unique index across instances
    expect(getBank().account('Other').chips).toBe(1000 + NUKE_PRICE);
    expect(await n(c, "SELECT count(*)::int AS n FROM nuke_events WHERE status = 'armed'")).toBe(1);
    expect(await a.markFlushed()).toBe(true);
    expect((await c.query('SELECT status FROM nuke_events')).rows[0]?.status).toBe('flushed');
  });

  it('detonates on schedule (fires the explosion hook)', async () => {
    const { c } = await world(); let now = 0;
    const s = new NukeSilo(c as never, () => now, 30); silos.push(s); await s.init();
    fund('Rich', NUKE_PRICE);
    const boom = new Promise<string>((res) => { s.onDetonate = (l) => res(l.by); });
    await s.buy('Rich', 'NUKE');
    expect(await boom).toBe('Rich');
  });
});
