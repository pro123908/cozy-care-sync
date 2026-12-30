// "InitiateCheckout" (Meta) + "begin_checkout" (Google Analytics), fired the
// moment a shopper CLICKS a button that sends them to checkout — the cart
// drawer's Checkout button and the bundle page's "Order now". It used to fire
// whenever the /checkout page loaded, which also counted reloads, back/forward
// returns and direct visits (one shopper could produce several events).
import { getUnitPrice, type Product } from "@/wcm/data";
import { trackMetaEvent, toMetaValue, uniqueContentIds } from "@/lib/meta-pixel";

export type CheckoutClickItem = {
  id?: string;
  qty?: number;
  size?: string;
  unit_price?: number;
  p?: Product;
};

/** "id~size~qty~price|id~size~qty~price": whole lines only, kept under the 200 characters meta-track stores per detail value. */
function checkoutItemsDetail(lines: { id: string; quantity: number; price: number; item: CheckoutClickItem }[]): string {
  let out = "";
  for (const l of lines) {
    const part = `${l.id}~${l.item.size ?? ""}~${l.quantity}~${toMetaValue(l.price)}`;
    const next = out ? `${out}|${part}` : part;
    if (next.length > 200) break;
    out = next;
  }
  return out;
}

export function trackCheckoutClick(items: CheckoutClickItem[], total: number, email?: string) {
  if (items.length === 0) return;

  const lines = items.map((item) => ({
    id: item.p?.id || item.id || "",
    quantity: Math.max(1, Number(item.qty) || 1),
    price: Number(item.unit_price ?? (item.p ? getUnitPrice(item.p, item.size) : 0)),
    item,
  }));

  trackMetaEvent(
    "InitiateCheckout",
    {
      content_ids: uniqueContentIds(lines.map((l) => l.id)),
      content_type: "product",
      num_items: lines.reduce((sum, l) => sum + l.quantity, 0),
      contents: lines.map((l) => ({ id: l.id, quantity: l.quantity, item_price: toMetaValue(l.price) })),
      value: toMetaValue(total),
      currency: "PKR",
      // Local only (meta-track keeps it in meta_events.event_detail and does not forward it to Meta): one entry per
      // cart line, "id~size~qty~price" joined with "|", so the admin live feed can show each item's price and size.
      detail: { items: checkoutItemsDetail(lines) },
    },
    { userData: { email } },
  );

}
