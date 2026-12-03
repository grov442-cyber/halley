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
}
