-- =====================================================================
-- Anti-Fraud & Order Protection Schema (STAGING / TEST DATABASE ONLY)
-- Run this ONLY on your staging/test Supabase project first.
-- Do NOT apply to production until all phases are tested and approved.
-- =====================================================================

-- 1. Public-only Turnstile widget settings.
-- Strictly exposes ONLY turnstile_enabled and turnstile_site_key.
-- Protection thresholds, mode, layers, and secrets are NEVER stored here.
create table if not exists public.security_public_config (
  id integer primary key check (id = 1),
  turnstile_enabled boolean not null default false,
  turnstile_site_key text not null default '',
  updated_at timestamptz not null default now()
);

alter table public.security_public_config enable row level security;
grant select on public.security_public_config to anon, authenticated;
revoke insert, update, delete on public.security_public_config from anon, authenticated;
drop policy if exists "Public can read turnstile site key only" on public.security_public_config;
create policy "Public can read turnstile site key only"
  on public.security_public_config for select to anon, authenticated using (true);

insert into public.security_public_config (id, turnstile_enabled, turnstile_site_key)
values (1, false, '')
on conflict (id) do nothing;

-- 2. Private server-only security configuration & HMAC/Turnstile secrets.
-- Accessible ONLY via SUPABASE_SECRET_KEY on the server.
create table if not exists public.security_config (
  id integer primary key check (id = 1),
  settings jsonb not null default '{}'::jsonb,
  hmac_secret text not null default '',
  ip_hash_secret text not null default '',
  turnstile_secret_key text not null default '',
  updated_at timestamptz not null default now()
);

alter table public.security_config enable row level security;
revoke all on public.security_config from anon, authenticated, public;

-- 3. Manual phone blacklist (server-only).
create table if not exists public.security_blacklist (
  id uuid primary key default gen_random_uuid(),
  phone text not null unique,
  reason text not null default 'حظر يدوي من لوحة التحكم',
  created_at timestamptz not null default now()
);

alter table public.security_blacklist enable row level security;
revoke all on public.security_blacklist from anon, authenticated, public;

-- 4. Quarantined / blocked orders queue for admin review & optional restore (server-only).
create table if not exists public.blocked_orders (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  slug text not null default '',
  sheet_tab text not null default 'Orders',
  customer_name text not null default '',
  phone text not null default '',
  city text not null default '',
  address text not null default '',
  product text not null default '',
  quantity integer not null default 1,
  delivery_type text not null default 'home',
  shipping_fee integer not null default 0,
  total integer not null default 0,
  block_reason text not null default '',
  risk_score integer not null default 0,
  risk_reasons jsonb not null default '[]'::jsonb,
  ip_hash text not null default '',
  status text not null default 'quarantined' check (status in ('quarantined', 'restoring', 'restored')),
  order_payload jsonb not null default '{}'::jsonb
);

create index if not exists idx_blocked_orders_created_at on public.blocked_orders (created_at desc);

alter table public.blocked_orders enable row level security;
revoke all on public.blocked_orders from anon, authenticated, public;

-- 5. Order velocity signals using HMAC-SHA256 IP fingerprints (never raw IPs) — server-only.
create table if not exists public.order_signals (
  id uuid primary key default gen_random_uuid(),
  phone text not null default '',
  ip_hash text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists idx_order_signals_ip_time on public.order_signals (ip_hash, created_at desc);
create index if not exists idx_order_signals_phone_time on public.order_signals (phone, created_at desc);

alter table public.order_signals enable row level security;
revoke all on public.order_signals from anon, authenticated, public;
