// Public endpoint behind the storefront checkout form. Once a shopper has typed a valid
// Pakistani mobile number, the checkout saves what they have entered so far (name, phone,
// address, city, cart) here, BEFORE they press Place Order. Staff follow up on the ones who
// never ordered from the admin "Abandoned checkouts" page.
//
// - One live row per browser (visitor_id); later saves update it. Once an order arrives for
//   the same phone, a DB trigger on orders flips the lead to 'ordered' (see migration
//   20261205000000_checkout_leads.sql), so only real drop-offs stay 'open'.
// - Writes use the service role; the table has no anon policy at all.
// - Validation + per-IP cap on distinct leads per hour. No WhatsApp or other outbound send.
// - A save is skipped if an order for that phone was placed in the last 30 minutes (the
//   checkout's last autosave can land just after the order).

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.4";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

// Same test numbers place-order uses: never create a follow-up lead for them.
const normalizePhone = (raw: string): string => {
  let d = raw.replace(/\D/g, "");
  if (d.startsWith("92")) d = `0${d.slice(2)}`;
  else if (d.length === 10 && d.startsWith("3")) d = `0${d}`;
  return d.slice(0, 11);
};
const TEST_PHONES = new Set(
  (Deno.env.get("META_TEST_PHONE_NUMBERS") || "03000000000").split(",").map((p) => normalizePhone(p.trim())).filter(Boolean),
);

const MAX_NEW_LEADS_PER_IP_PER_HOUR = 8;
const RECENT_ORDER_MS = 30 * 60 * 1000;

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

function corsHeaders(origin: string | null) {
  return {
    "Access-Control-Allow-Origin": origin ?? "*",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
}

function json(body: unknown, status = 200, origin: string | null = null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
  });
}

const clean = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const s = v.replace(/\s+/g, " ").trim().slice(0, max);
  return s || null;
};

function utmOf(url: string | null): { campaign: string | null; content: string | null; landing: string | null } {
  if (!url) return { campaign: null, content: null, landing: null };
  try {
    const u = new URL(url);
    u.searchParams.delete("fbclid");
    return {
      campaign: clean(u.searchParams.get("utm_campaign"), 64),
      content: clean(u.searchParams.get("utm_content"), 64),
      landing: clean(`${u.origin}${u.pathname}${u.search}`, 500),
    };
  } catch {
    return { campaign: null, content: null, landing: null };
  }
}

Deno.serve(
  {
    onError: () =>
      new Response(JSON.stringify({ error: "Internal error" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }),
  },
  async (req: Request) => {
    const origin = req.headers.get("origin");
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405, origin);

    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return json({ error: "Invalid request" }, 400, origin);

    const visitorId = clean(body.visitor_id, 64);
    const phone = typeof body.phone === "string" ? normalizePhone(body.phone) : "";
    if (!visitorId || visitorId.length < 8) return json({ error: "Missing visitor" }, 400, origin);
    if (!/^03\d{9}$/.test(phone)) return json({ error: "Invalid phone" }, 400, origin);
    // Quietly accept (and drop) test numbers so the checkout test flow behaves normally.
    if (TEST_PHONES.has(phone)) return json({ ok: true, skipped: "test" }, 200, origin);

    // Items: [{ id, qty, size? }]
    const rawItems = Array.isArray(body.items) ? body.items.slice(0, 30) : [];
    const items: { id: string; qty: number; size?: string }[] = [];
    for (const it of rawItems as Array<Record<string, unknown>>) {
      const id = clean(it?.id, 64);
      const qty = Math.max(1, Math.min(99, Math.floor(Number(it?.qty) || 1)));
      if (!id) continue;
      const size = clean(it?.size, 40);
      items.push({ id, qty, ...(size ? { size } : {}) });
    }
    if (items.length === 0) return json({ ok: true, skipped: "empty" }, 200, origin);

    const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0]?.trim() || null;

    // An order for this phone a moment ago means the shopper already converted.
    const sinceOrder = new Date(Date.now() - RECENT_ORDER_MS).toISOString();
    const { count: recentOrders } = await supabase
      .from("orders")
      .select("id", { count: "exact", head: true })
      .eq("phone", phone)
      .gte("created_at", sinceOrder);
    if ((recentOrders ?? 0) > 0) return json({ ok: true, skipped: "ordered" }, 200, origin);

    // Value of the items at current catalogue prices (display only; no shipping).
    const { data: prices } = await supabase.from("products").select("id, price").in("id", items.map((i) => i.id));
    const priceOf = new Map<string, number>((prices ?? []).map((p: { id: string; price: number }) => [p.id, Number(p.price) || 0]));
    const itemsTotal = items.reduce((s, i) => s + (priceOf.get(i.id) ?? 0) * i.qty, 0);

    const utm = utmOf(clean(body.event_source_url, 800));
    const fields = {
      customer_name: clean(body.name, 80),
      phone,
      email: clean(body.email, 120),
      address: clean(body.address, 300),
      city: clean(body.city, 60),
      landmark: clean(body.landmark, 120),
      items,
      items_total: itemsTotal,
      last_seen_at: new Date().toISOString(),
    };

    const { data: existing } = await supabase
      .from("checkout_leads")
      .select("id, utm_campaign, utm_content, landing_url")
      .eq("visitor_id", visitorId)
      .neq("status", "ordered")
      .maybeSingle();

    if (existing) {
      // Keep the first attribution we saw; fill it in only if it was empty.
      const { error } = await supabase
        .from("checkout_leads")
        .update({
          ...fields,
          utm_campaign: existing.utm_campaign ?? utm.campaign,
          utm_content: existing.utm_content ?? utm.content,
          landing_url: existing.landing_url ?? utm.landing,
        })
        .eq("id", existing.id);
      if (error) {
        console.error("[save-checkout-lead] update failed", error.message);
        return json({ error: "Could not save" }, 500, origin);
      }
      return json({ ok: true }, 200, origin);
    }

    if (ip) {
      const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const { count } = await supabase
        .from("checkout_leads")
        .select("id", { count: "exact", head: true })
        .eq("ip_address", ip)
        .gte("created_at", since);
      if ((count ?? 0) >= MAX_NEW_LEADS_PER_IP_PER_HOUR) return json({ error: "Too many requests" }, 429, origin);
    }

    const { error } = await supabase.from("checkout_leads").insert({
      visitor_id: visitorId,
      ...fields,
      utm_campaign: utm.campaign,
      utm_content: utm.content,
      landing_url: utm.landing,
      ip_address: ip,
      user_agent: clean(req.headers.get("user-agent"), 300),
    });
    // A parallel save for the same browser won the unique index: fine, the next autosave updates it.
    if (error && error.code !== "23505") {
      console.error("[save-checkout-lead] insert failed", error.message);
      return json({ error: "Could not save" }, 500, origin);
    }
    return json({ ok: true }, 200, origin);
  },
);
