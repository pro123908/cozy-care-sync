// Abandoned-checkout capture: once a valid mobile number is typed in checkout, the details
// entered so far are saved (debounced) to the save-checkout-lead edge function so staff can
// follow up if the order is never placed. Fire-and-forget: a failure here never affects checkout.
import { getOrCreateVisitorId } from "@/lib/meta-pixel";

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL;
const SUPABASE_PUBLIC_KEY =
  import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || import.meta.env.VITE_SUPABASE_ANON_KEY;

export type CheckoutLeadPayload = {
  name: string;
  phone: string;
  email?: string;
  address: string;
  city: string;
  landmark?: string;
  items: { id: string; qty: number; size?: string }[];
};

export function saveCheckoutLead(payload: CheckoutLeadPayload): void {
  const visitorId = getOrCreateVisitorId();
  if (!SUPABASE_URL || !SUPABASE_PUBLIC_KEY || !visitorId) return;
  try {
    void fetch(`${SUPABASE_URL}/functions/v1/save-checkout-lead`, {
      method: "POST",
      keepalive: true,
      headers: {
        "Content-Type": "application/json",
        apikey: SUPABASE_PUBLIC_KEY,
        Authorization: `Bearer ${SUPABASE_PUBLIC_KEY}`,
      },
      body: JSON.stringify({
        visitor_id: visitorId,
        ...payload,
        event_source_url: window.location.href,
      }),
    }).catch(() => {});
  } catch {
    /* ignore */
  }
}
