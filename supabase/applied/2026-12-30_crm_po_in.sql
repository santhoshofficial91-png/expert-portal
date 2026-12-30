-- 2026-12-30 CRM vendor POs → ExpertOne PO requests (Santhosh). Only adds: one new table, one read function, one off switch.
-- Nothing existing is changed. The crm-po function (service role) writes here; the app reads through crm_po_list().
create table if not exists public.crm_po_in (
  crm_po_id   text primary key,
  version     int  not null default 1,
  po_number   text not null default '',
  payload     jsonb not null default '{}'::jsonb,
  por_id      text,               -- the PO request (docs col 'por') made from it, or the earlier request it matched
  status      text not null default 'Requested',   -- Requested | Already requested | Updated | Not updated
  note        text not null default '',
  received_at timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
alter table public.crm_po_in enable row level security;   -- no policies: only the server function writes or reads it directly
revoke all on public.crm_po_in from anon, authenticated;

-- CRM PO list for the app: Admin / Sub Admin / PO desk see all; others the ones whose PO request they can see
create or replace function public.crm_po_list()
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'crm_po_id', c.crm_po_id, 'version', c.version, 'po_number', c.po_number, 'status', c.status, 'note', c.note,
      'received_at', c.received_at, 'updated_at', c.updated_at, 'por_id', c.por_id,
      'por_no', d.data->>'no', 'por_status', d.data->>'status', 'por_by', d.data->>'by', 'tally_po', d.data->>'poNo',
      'po_date', c.payload->>'po_date', 'vendor', c.payload->'vendor'->>'name', 'gstin', c.payload->'vendor'->>'gstin',
      'items', c.payload->'items', 'grand_total', c.payload->'grand_total', 'raised_by', c.payload->>'raised_by',
      'approved_by', c.payload->>'approved_by', 'so', c.payload->>'sales_order_number', 'enq', c.payload->>'enquiry_number',
      'customer', c.payload->>'customer', 'payment_terms', c.payload->>'payment_terms', 'expected_delivery', c.payload->>'expected_delivery')
    order by c.received_at desc), '[]'::jsonb)
  from public.crm_po_in c left join public.docs d on d.col = 'por' and d.id = c.por_id
  where my_role() in ('Admin','Sub Admin') or is_po_desk() or (d.data is not null and por_can_see(d.data));
$$;
revoke all on function public.crm_po_list() from public, anon;
grant execute on function public.crm_po_list() to authenticated;

-- off switch (not a secret): the crm-po function answers 503 until this is 'on'
insert into public.app_secrets(k, v) values ('crm_po_enabled', 'off') on conflict (k) do nothing;
