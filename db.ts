// Postgres (Railway). Markets Halley opened, trades it relayed, and how each market settled.
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { Pool } = require("pg");

const url = process.env.DATABASE_URL;
export const pool = url ? new Pool({ connectionString: url, max: 5, ssl: /railway\.internal/.test(url) ? false : { rejectUnauthorized: false } }) : null;

export async function q<T = any>(text: string, values: unknown[] = []): Promise<T[]> {
  if (!pool) throw Object.assign(new Error("db_not_configured"), { status: 503 });
  return (await pool.query(text, values)).rows as T[];
}

export async function migrate() {
  if (!pool) return;
  await q(`create table if not exists markets (
    id serial primary key,
    market_id bigint not null,
    pda text not null unique,
    mint text not null,
    symbol text not null,
    question text not null,
    dir text not null check (dir in ('above','below')),
    strike double precision not null,
    spot double precision not null,
    days double precision not null,
    fair double precision not null,
    seed_bps int not null,
    source text not null,
    coverage80 double precision,
    liquidity_usdc double precision not null,
    creator text not null,
    tx text not null,
    created_at timestamptz not null default now(),
    end_at timestamptz not null,
    settled_at timestamptz,
    settle_price double precision,
    outcome text check (outcome in ('yes','no')),
    settle_tx text,
    settle_error text
  )`);
  await q(`alter table markets add column if not exists kind text not null default 'close'`);
  await q(`alter table markets add column if not exists position jsonb`);
  await q(`alter table markets add column if not exists settle_proof jsonb`);
  // liquidity Halley took back into the maker's stock after the market resolved
  await q(`alter table markets add column if not exists reclaimed_at timestamptz`);
  await q(`alter table markets add column if not exists reclaimed double precision`);
  await q(`alter table markets add column if not exists reclaim_tries int not null default 0`);
  await q(`alter table markets add column if not exists touched_at timestamptz`);
  await q(`alter table markets add column if not exists thinned_at timestamptz`);
  await q(`alter table markets add column if not exists touch_price double precision`);
  await q(`alter table markets add column if not exists close_note text`);
  await q(`alter table markets add column if not exists ladder text`);   // cover ladder: the UTC date the shared rung closes (ladder.ts)
  await q(`alter table markets add column if not exists program text`);
  await q(`alter table commits add column if not exists seal_index bigint`);   // Seal account number in Halley's program
  await q(`alter table commits add column if not exists seal_root text`);
  await q(`alter table commits add column if not exists seal_tx text`);   // 'halley-guard': listed, touched and settled by Halley's own Solana program from Pyth
  await q(`alter table markets add column if not exists program_touch_tx text`);   // the program's record_touch transaction
  await q(`create index if not exists markets_open on markets (end_at) where settled_at is null`);
  await q(`create table if not exists trades (
    id serial primary key,
    pda text not null references markets(pda),
    wallet text not null,
    action text not null,
    amount double precision,
    tx text not null unique,
    at timestamptz not null default now()
  )`);
  await q(`create index if not exists trades_pda on trades (pda)`);
  await q(`alter table trades add column if not exists shares double precision`);
  await q(`create table if not exists watches (
    id serial primary key,
    chat_id bigint not null,
    address text not null,
    created_at timestamptz not null default now(),
    checked_at timestamptz,
    state jsonb,
    unique (chat_id, address)
  )`);
  await q(`create table if not exists tg_users (
    user_id bigint primary key,
    settings jsonb not null default '{}',
    created_at timestamptz not null default now(),
    seen_at timestamptz not null default now()
  )`);
  // quality: every probability we test, and what happened
  await q(`create table if not exists checks (
    id bigserial primary key,
    run text not null check (run in ('back','fwd')),
    model text not null check (model in ('engine','open')),
    asset text not null,
    made_at timestamptz not null,
    spot double precision not null,
    level double precision not null,
    dist double precision not null,
    hours int not null,
    p double precision not null,
    due_at timestamptz not null,
    touched boolean,
    extreme double precision,
    resolved_at timestamptz,
    unique (run, model, asset, made_at, level, hours)
  )`);
  await q(`create index if not exists checks_due on checks (due_at) where touched is null`);
  // account of a connected wallet
  await q(`create table if not exists accounts (
    address text primary key,
    settings jsonb not null default '{}',
    tg_user bigint,
    read_upto bigint,
    created_at timestamptz not null default now(),
    seen_at timestamptz not null default now()
  )`);
  await q(`alter table accounts add column if not exists client text`);
  await q(`create table if not exists commits (
    id serial primary key,
    at timestamptz not null default now(),
    kind text not null,
    first_id bigint not null,
    last_id bigint not null,
    n int not null,
    hash text not null,
    tx text,
    first_due timestamptz
  )`);
  await q(`alter table commits add column if not exists seal_index bigint`);   // Seal account number in Halley's program
  await q(`alter table commits add column if not exists seal_root text`);
  await q(`alter table commits add column if not exists seal_tx text`);
  await q(`create table if not exists keeper (
    id serial primary key,
    at timestamptz not null default now(),
    pda text not null,
    fair double precision,
    target double precision,
    from_price double precision,
    to_price double precision,
    dir text,
    usdc double precision,
    tx text,
    note text
  )`);
  await q(`alter table checks drop constraint if exists checks_run_check`);
  await q(`alter table checks add constraint checks_run_check check (run in ('back','fwd','pos'))`);
  await q(`update commits set kind = 'late' where id = 1 and n = 3192 and kind = 'checks'`);
  await q(`create table if not exists acct_watches (
    id serial primary key,
    owner text not null references accounts(address) on delete cascade,
    address text not null,
    created_at timestamptz not null default now(),
    checked_at timestamptz,
    state jsonb,
    unique (owner, address)
  )`);
  await q(`create table if not exists alerts (
    id bigserial primary key,
    owner text not null,
    kind text not null,
    address text,
    text text not null,
    at timestamptz not null default now()
  )`);
  await q(`create index if not exists alerts_owner on alerts (owner, id desc)`);
  // plan: Pro is paid in mUSDC to Halley's treasury on Solana; every payment is a transaction
  await q(`alter table accounts add column if not exists plan_until timestamptz`);
  await q(`alter table accounts add column if not exists lang text`);   // the reader's language for alerts
  await q(`alter table tg_users add column if not exists lang text`);
  await q(`create table if not exists payments (
    id serial primary key,
    wallet text not null,
    kind text not null,
    amount double precision not null,
    tx text not null unique,
    until timestamptz,
    at timestamptz not null default now()
  )`);
  // act: what users opened, cut, closed or funded on a venue through Halley (the venue holds the position)
  await q(`create table if not exists venue_actions (
    id serial primary key,
    wallet text not null,
    venue text not null,
    action text not null,
    symbol text,
    side text,
    leverage double precision,
    amount double precision,
    notional double precision,
    tx text,
    meta jsonb,
    at timestamptz not null default now()
  )`);
  await q(`create index if not exists venue_actions_wallet on venue_actions (wallet, id desc)`);
  // agent wallets: a venue key the user authorised to manage (never withdraw) their account; sealed, server-side only
  await q(`create table if not exists agents (
    wallet text not null,
    venue text not null,
    agent text not null,
    sealed text not null,
    guard boolean not null default true,
    created_at timestamptz not null default now(),
    revoked_at timestamptz,
    primary key (wallet, venue)
  )`);
  await q(`alter table agents add column if not exists account text`);   // the venue account the agent acts for (Hyperliquid: the EVM address)
  // carry: a funding leg on a perp plus a hedge leg, watched as one position until both legs are closed
  await q(`create table if not exists carries (
    id serial primary key,
    wallet text not null,
    venue text not null default 'pacifica',
    symbol text not null,
    side text not null,
    hedge text not null,
    qty double precision not null,
    entry double precision not null,
    leverage double precision not null,
    margin double precision not null,
    auto boolean not null default false,
    status text not null default 'open',
    opened_at timestamptz not null default now(),
    closed_at timestamptz,
    reason text,
    quote jsonb,
    state jsonb,
    result jsonb
  )`);
  await q(`create index if not exists carries_open on carries (status, wallet)`);
  // keep me covered: renew a policy at its close from a budget the owner approved (SPL delegate), until stopped
  await q(`create table if not exists cover_renewals (
    id bigserial primary key,
    owner text not null,
    pda text not null,
    asset text not null,
    symbol text not null,
    hours int not null,
    amount double precision not null,
    times_left int not null,
    wallet text,
    coin text,
    side text,
    venue text,
    active boolean not null default true,
    approve_tx text,
    last_tx text,
    note text,
    renewals int not null default 0,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`);
  await q(`create index if not exists cover_renewals_active on cover_renewals (active, pda)`);
  // MCP and API keys (10.12.2026): plans for agents, hashed keys, daily use, webhooks
  await q(`alter table checks add column if not exists p_dir double precision`);
  await q(`create table if not exists pending_tx (ref text primary key, data jsonb not null, exp timestamptz not null)`);
  await q(`alter table accounts add column if not exists mcp_plan text`);
  await q(`alter table accounts add column if not exists mcp_until timestamptz`);
  await q(`alter table accounts add column if not exists mcp_extra integer not null default 0`);
  await q(`create table if not exists api_keys (id serial primary key, hash text not null unique, prefix text not null, wallet text not null, name text,
    created_at timestamptz not null default now(), revoked_at timestamptz)`);
  await q(`create table if not exists api_usage (key_id integer not null, day date not null, n integer not null default 0, primary key (key_id, day))`);
  await q(`create table if not exists api_hooks (id serial primary key, owner text not null, address text not null, url text not null,
    threshold double precision not null default 0.15, fired_at timestamptz, created_at timestamptz not null default now())`);
}
