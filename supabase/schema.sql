-- Run this once in the Supabase SQL Editor.
create table if not exists public.product_settings (
  id integer primary key check (id = 1),
  data jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.product_settings enable row level security;
grant select on public.product_settings to anon, authenticated;
drop policy if exists "Public can read product settings" on public.product_settings;
create policy "Public can read product settings"
  on public.product_settings for select to anon, authenticated using (true);

-- Writes use the server-only service role key after admin authentication.
revoke insert, update, delete on public.product_settings from anon, authenticated;

insert into public.product_settings (id, data)
values (1, '{}'::jsonb)
on conflict (id) do nothing;

create table if not exists public.products (
  slug text primary key check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  template_id text not null default 'storedz'
    check (template_id in ('storedz', 'classic', 'luxury', 'modern', 'medical', 'cosmetics')),
  theme_color text not null default '#0f766e'
    check (theme_color ~ '^#[0-9A-Fa-f]{6}$'),
  sheet_tab text not null default 'Orders'
    check (length(trim(sheet_tab)) between 1 and 100),
  data jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Upgrade existing installations cleanly to accept the 'storedz' and 'cosmetics' templates.
alter table public.products drop constraint if exists products_template_id_check;
alter table public.products add constraint products_template_id_check
  check (template_id in ('storedz', 'classic', 'luxury', 'modern', 'medical', 'cosmetics'));
alter table public.products alter column template_id set default 'storedz';
alter table public.products alter column theme_color set default '#0f766e';

alter table public.products enable row level security;
grant select on public.products to anon, authenticated;
revoke insert, update, delete on public.products from anon, authenticated;
drop policy if exists "Public can read products" on public.products;
create policy "Public can read products"
  on public.products for select to anon, authenticated using (true);

insert into public.products (slug, template_id, theme_color, sheet_tab, data)
select 'main-product',
  coalesce(nullif(data->>'template_id', ''), 'storedz'),
  coalesce(nullif(data->>'theme_color', ''), '#0f766e'),
  coalesce(nullif(data->>'sheet_tab', ''), 'Orders'),
  data || jsonb_build_object(
    'slug', 'main-product',
    'template_id', coalesce(nullif(data->>'template_id', ''), 'storedz'),
    'theme_color', coalesce(nullif(data->>'theme_color', ''), '#0f766e'),
    'sheet_tab', coalesce(nullif(data->>'sheet_tab', ''), 'Orders')
  )
from public.product_settings
where id = 1 and data <> '{}'::jsonb
on conflict (slug) do nothing;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('product-images', 'product-images', true, 5242880,
  array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update set public = true, file_size_limit = 5242880,
  allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp'];

-- Private dashboard password storage (independent of Supabase Auth).
-- Only server-side API routes using SUPABASE_SECRET_KEY can access this table.
create table if not exists public.dashboard_auth (
  id integer primary key check (id = 1),
  salt text not null,
  password_hash text not null,
  session_secret text not null,
  updated_at timestamptz not null default now()
);

alter table public.dashboard_auth enable row level security;
revoke all on public.dashboard_auth from anon, authenticated, public;

-- Store-wide 69-wilaya shipping rates & delivery options (public read for landing pages, server-only write).
create table if not exists public.shipping_settings (
  id integer primary key check (id = 1),
  data jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.shipping_settings enable row level security;
grant select on public.shipping_settings to anon, authenticated;
revoke insert, update, delete on public.shipping_settings from anon, authenticated;
drop policy if exists "Public can read shipping settings" on public.shipping_settings;
create policy "Public can read shipping settings"
  on public.shipping_settings for select to anon, authenticated using (true);

insert into public.shipping_settings (id, data)
values (1, '{}'::jsonb)
on conflict (id) do nothing;

-- Private carrier API credentials (Yalidine / ZR Express / Ecotrack / Maystro).
-- Strictly server-only via SUPABASE_SECRET_KEY; never exposed to anon or browser clients.
create table if not exists public.shipping_credentials (
  id integer primary key check (id = 1),
  api_id text not null default '',
  api_token text not null default '',
  updated_at timestamptz not null default now()
);

alter table public.shipping_credentials enable row level security;
revoke all on public.shipping_credentials from anon, authenticated, public;
