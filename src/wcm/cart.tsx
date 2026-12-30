import React, { useEffect, useState } from "react";
import { rememberAllowToOpenAsked } from "@/lib/allow-to-open";
import {
  PRODUCTS,
  PKR,
  getUnitPrice,
  computeShipping,
  computeBundles,
  isKarachiCity,
  isKarachiOnlyProduct,
  isOutOfStockBlocked,
  FREE_SHIPPING_THRESHOLD,
  FREE_SHIPPING_THRESHOLD_OTHER_CITIES,
  SHIPPING_COST_OTHER_CITIES,
  REWARD_COUPON_THRESHOLD,
  REWARD_COUPON_DISCOUNT,
  type Product,
} from "./data";
import { Icons } from "./icons";
import { ProductImage, Btn, TextField, Section, Row, Select } from "./ui";
import type { SelectOption } from "./ui";
import { getSupabase } from "@/integrations/supabase/client";
import { trackBundleClick, trackEngagementEvent, trackMetaEvent } from "@/lib/meta-pixel";
import { saveCheckoutLead } from "@/lib/checkout-lead";
import { startCheckoutSession, updateCheckoutState, trackCheckout, trackCheckoutOnce } from "@/lib/checkout-tracking";
import { BundleCountdown, useBundlesActive } from "./bundle-clock";
import { BundleAppliedTracker } from "./bundle-tracking";

type CartLine = { id: string; qty: number; size?: string };
type CartItem = CartLine & { p: Product };
const MAX_QTY_PER_PRODUCT = 5;
// Only suggest quick adds when the gap is small enough for an impulse add-on.
const QUICK_ADD_MAX_GAP = 1500;
const FALLBACK_CITIES = ["Islamabad", "Karachi", "Lahore"];
const CITY_OPTIONS: SelectOption[] = FALLBACK_CITIES.map((city) => ({ value: city, label: city }));

// Pakistani mobile numbers only — same normalization/validation as the admin
// app's "Add order" dialog (app/orders/page.tsx), so a storefront-placed
// order and a phone/WhatsApp order manually entered in admin land on the
// same canonical "03XXXXXXXXX" digit string. Normalizes 92XXXXXXXXXX / bare
// 3XXXXXXXXX (no leading 0) / already-local input the same way.
function pkPhoneDigits(raw: string): string {
  let digits = raw.replace(/\D/g, "");
  if (digits.startsWith("92")) digits = `0${digits.slice(2)}`;
  else if (digits.length === 10 && digits.startsWith("3")) digits = `0${digits}`;
  return digits.slice(0, 11);
}

function formatPkPhone(digits: string): string {
  return digits.length > 4 ? `${digits.slice(0, 4)}-${digits.slice(4)}` : digits;
}

function isValidPkPhone(digits: string): boolean {
  return /^03\d{9}$/.test(digits);
}

export type CheckoutData = {
  items: CartItem[];
  subtotal: number;
  shipping: number;
  total: number;
};

export type PlacedOrderData = CheckoutData & {
  ship: {
    name: string;
    phone: string;
    email: string;
    address: string;
    city: string;
    landmark: string;
  };
  pay: string;
  promo_code?: string;
};

export function CartDrawer({
  open,
  cart,
  products: liveProducts,
  setCart,
  onRemove,
  onClose,
  onCheckout,
}: {
  open: boolean;
  cart: CartLine[];
  products?: Product[];
  setCart: React.Dispatch<React.SetStateAction<CartLine[]>>;
  onRemove: (p: Product, qty: number, size?: string) => void;
  onClose: () => void;
  onCheckout: (items: CartItem[], subtotal: number, shipping: number, total: number) => void;
}) {
  const isMobile = useIsMobile();
  useBundlesActive();
  const mobileBottomNavInset = "calc(env(safe-area-inset-bottom, 0px) + 58px)";

  if (!open) return null;
  const catalog = liveProducts && liveProducts.length > 0 ? liveProducts : PRODUCTS;
  const items: CartItem[] = cart
    .map((c) => ({ ...c, p: catalog.find((p) => p.id === c.id) as Product }))
    .filter((x) => x.p);
  const subtotal = items.reduce((s, x) => s + getUnitPrice(x.p, x.size) * x.qty, 0);
  // The delivery city isn't known until checkout, so show the Karachi estimate
  // here (the advertised offer). Checkout recomputes this from the entered city.
  const bundles = computeBundles(items.map((x) => ({ id: x.id, qty: x.qty, price: getUnitPrice(x.p, x.size) })));
  const shipping = computeShipping(subtotal, "Karachi", bundles.total > 0);
  const total = subtotal + shipping - bundles.total;
  // Best still-open bundle: cart has one product of a pair but not its partner.
  const bundleTip = bundles.suggestions
    .map((sg) => ({ sg, partner: catalog.find((p) => p.id === sg.missingId) }))
    .find(({ partner }) => partner && !partner.size_options?.length && !partner.variant_options?.length);
  const addBundlePartner = (partner: Product) => {
    setCart((c) => {
      const i = c.findIndex((x) => x.id === partner.id);
      if (i >= 0) return c.map((x, idx) => (idx === i ? { ...x, qty: Math.min(MAX_QTY_PER_PRODUCT, x.qty + 1) } : x));
      return [...c, { id: partner.id, qty: 1 }];
    });
  };
  // Quick adds that close the gap to the next free-delivery tier (Rs 2,500 Karachi,
  // then Rs 5,000 everywhere): in stock, one price, not Karachi-only, not already in
  // the cart. Items that unlock the tier in one tap come first, then the closest below.
  const nextTarget =
    subtotal >= FREE_SHIPPING_THRESHOLD ? FREE_SHIPPING_THRESHOLD_OTHER_CITIES : FREE_SHIPPING_THRESHOLD;
  const deliveryGap = nextTarget - subtotal;
  const cartIds = new Set(items.map((x) => x.id));
  const gapPicks =
    subtotal > 0 &&
    deliveryGap > 0 &&
    deliveryGap <= QUICK_ADD_MAX_GAP &&
    !(bundles.total > 0 && subtotal < FREE_SHIPPING_THRESHOLD)
      ? catalog
          .filter(
            (p) =>
              !cartIds.has(p.id) &&
              p.price > 0 &&
              p.price <= 3000 &&
              p.stock !== "Out of stock" &&
              !isOutOfStockBlocked(p) &&
              !p.size_options?.length &&
              !p.variant_options?.length &&
              !isKarachiOnlyProduct(p),
          )
          .sort(
            (a, b) =>
              Number(a.price < deliveryGap) - Number(b.price < deliveryGap) ||
              Math.abs(a.price - deliveryGap) - Math.abs(b.price - deliveryGap) ||
              (b.delivered_sales_count ?? 0) - (a.delivered_sales_count ?? 0),
          )
          .slice(0, 3)
      : [];
  const update = (id: string, size: string | undefined, qty: number) => {
    if (qty <= 0) {
      const item = items.find((x) => x.id === id && x.size === size);
      if (item) onRemove(item.p, item.qty, item.size);
      return;
    }
    setCart((c) =>
      c.map((x) =>
        x.id === id && x.size === size
          ? { ...x, qty: Math.min(MAX_QTY_PER_PRODUCT, Math.max(1, qty)) }
          : x,
      ),
    );
  };

  return (
    <>
      <BundleAppliedTracker
        bundles={bundles}
        nameOf={(id) => catalog.find((p) => p.id === id)?.name ?? id}
        source="cart"
      />
      <div
        onClick={onClose}
        style={{
          position: "fixed",
          top: 0,
          left: 0,
          right: 0,
          bottom: isMobile ? mobileBottomNavInset : 0,
          background: "var(--overlay)",
          zIndex: 90,
          animation: "fadeIn .2s ease",
        }}
      />
      <aside
        className="wcm-cart-drawer"
        style={{
          position: "fixed",
          top: 0,
          right: 0,
          bottom: isMobile ? mobileBottomNavInset : 0,
          height: isMobile ? `calc(100vh - ${mobileBottomNavInset})` : "100vh",
          width: "30vw",
          maxWidth: "96vw",
          background: "var(--card)",
          zIndex: 100,
          display: "flex",
          flexDirection: "column",
          boxShadow: "-20px 0 60px -20px rgba(0,0,0,.3)",
          animation: "slideIn .25s ease",
          overflow: "hidden",
        }}
      >
        <style>{`
          @keyframes fadeIn{from{opacity:0}to{opacity:1}}
          @keyframes slideIn{from{transform:translateX(20px);opacity:0}to{transform:translateX(0);opacity:1}}
        `}</style>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "18px 22px",
            borderBottom: "1px solid var(--line)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div
              style={{
                width: 34,
                height: 34,
                borderRadius: 10,
                background: "var(--grad-soft)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "var(--blue-700)",
              }}
            >
              {Icons.cart}
            </div>
            <div>
              <div style={{ fontSize: 16, fontWeight: 800 }}>Your cart</div>
              <div style={{ fontSize: 12, color: "var(--ink-4)" }}>
                {items.length} {items.length === 1 ? "item" : "items"}
              </div>
            </div>
          </div>
          <button
            onClick={onClose}
            style={{
              width: 32,
              height: 32,
              borderRadius: 10,
              border: "1px solid var(--line)",
              background: "var(--card)",
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {Icons.close}
          </button>
        </div>

        <div style={{ flex: 1, overflowY: "auto", padding: "14px 22px" }}>
          {items.length === 0 ? (
            <div style={{ padding: "40px 12px", textAlign: "center", color: "var(--ink-4)" }}>
              <div
                style={{
                  width: 60,
                  height: 60,
                  borderRadius: 18,
                  background: "var(--grad-soft)",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "var(--blue-700)",
                  marginBottom: 10,
                }}
              >
                {Icons.cart}
              </div>
              <div style={{ fontSize: 15, fontWeight: 700, color: "var(--ink-2)" }}>
                Your cart is empty
              </div>
              <div style={{ fontSize: 13, marginTop: 4 }}>
                Browse products and add care essentials.
              </div>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {items.map(({ p, qty, size }) => (
                <div
                  key={`${p.id}-${size || "default"}`}
                  style={{
                    display: "grid",
                    gridTemplateColumns: "68px 1fr auto",
                    gap: 12,
                    alignItems: "center",
                    padding: 10,
                    border: "1px solid var(--line)",
                    borderRadius: 14,
                    background: "var(--card)",
                  }}
                >
                  <div style={{ width: 68, height: 68, borderRadius: 10, overflow: "hidden" }}>
                    <ProductImage product={p} />
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 11, color: "var(--ink-4)", fontWeight: 600 }}>
                      {p.brand}
                    </div>
                    {size && (
                      <div style={{ fontSize: 11, color: "var(--ink-4)", marginTop: 2 }}>
                        Selection: {size}
                      </div>
                    )}
                    <div
                      style={{
                        fontSize: 14,
                        fontWeight: 700,
                        color: "var(--ink)",
                        lineHeight: 1.25,
                      }}
                    >
                      {p.name}
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6 }}>
                      <div
                        style={{
                          display: "inline-flex",
                          border: "1px solid var(--line)",
                          borderRadius: 10,
                          overflow: "hidden",
                        }}
                      >
                        <button onClick={() => update(p.id, size, qty - 1)} style={miniBtn}>
                          {Icons.minus}
                        </button>
                        <input
                          type="text"
                          inputMode="numeric"
                          pattern="[0-9]*"
                          value={qty}
                          aria-label={`Quantity for ${p.name}`}
                          onChange={(e) => {
                            const digits = e.target.value.replace(/\D/g, "");
                            if (digits === "") return;
                            // update() treats qty<=0 as "remove this item" — correct for
                            // the minus button, but typing a bare "0" while editing this
                            // field (e.g. the first digit of an intended "10") would
                            // otherwise delete the line and unmount this input mid-edit.
                            // Clamp to 1 here; removal stays a deliberate minus-button action.
                            update(p.id, size, Math.min(MAX_QTY_PER_PRODUCT, Math.max(1, Number(digits))));
                          }}
                          onBlur={(e) => {
                            if (e.target.value.trim() === "") update(p.id, size, 1);
                          }}
                          style={{
                            width: 30,
                            border: "none",
                            background: "transparent",
                            textAlign: "center",
                            fontWeight: 700,
                            fontSize: 13,
                            lineHeight: "30px",
                            fontFamily: "inherit",
                            color: "var(--ink)",
                            padding: 0,
                          }}
                        />
                        <button
                          onClick={() => update(p.id, size, qty + 1)}
                          style={{ ...miniBtn, opacity: qty >= MAX_QTY_PER_PRODUCT ? 0.5 : 1 }}
                          disabled={qty >= MAX_QTY_PER_PRODUCT}
                        >
                          {Icons.plus}
                        </button>
                      </div>
                      <button
                        onClick={() => update(p.id, size, 0)}
                        aria-label="Remove"
                        style={{
                          width: 30,
                          height: 30,
                          borderRadius: 8,
                          border: "1px solid var(--line)",
                          background: "var(--card)",
                          color: "var(--ink-4)",
                          cursor: "pointer",
                          display: "inline-flex",
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        {Icons.trash}
                      </button>
                    </div>
                  </div>
                  <div style={{ textAlign: "right", fontWeight: 800, fontSize: 14 }}>
                    {PKR(getUnitPrice(p, size) * qty)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div
          style={{
            borderTop: "1px solid var(--line)",
            padding: "16px 22px",
            background: "var(--card-2)",
          }}
        >
          {items.some((x) => isKarachiOnlyProduct(x.p)) && (
            <div
              style={{
                marginBottom: 12,
                padding: "10px 12px",
                borderRadius: 10,
                background: "var(--pill-warn-bg)",
                color: "var(--pill-warn-fg)",
                fontSize: 12.5,
                fontWeight: 600,
                lineHeight: 1.4,
              }}
            >
              <span aria-hidden="true">📍</span> {items.filter((x) => isKarachiOnlyProduct(x.p)).map((x) => x.p.name).join(", ")}{" "}
              can only be delivered in Karachi.
            </div>
          )}
          {bundleTip?.partner && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                marginBottom: 12,
                padding: "10px 12px",
                borderRadius: 10,
                background: "var(--pill-success-bg)",
                color: "var(--pill-success-fg)",
                fontSize: 12.5,
                fontWeight: 600,
                lineHeight: 1.4,
              }}
            >
              <span>
                <span aria-hidden="true">🎁</span> Add <strong style={{ fontWeight: 800 }}>{bundleTip.partner.name}</strong>{" "}
                ({PKR(bundleTip.partner.price)}) and save {PKR(bundleTip.sg.bundle.discount)}
                <BundleCountdown style={{ display: "flex", marginTop: 6, width: "fit-content" }} />
              </span>
              <button
                type="button"
                onClick={() => {
                  const partner = bundleTip.partner!;
                  const have = catalog.find((p) => p.id === bundleTip.sg.haveId);
                  trackBundleClick({
                    productIds: [bundleTip.sg.haveId, partner.id],
                    label: `${have?.name ?? bundleTip.sg.haveId} + ${partner.name}`,
                    source: "cart",
                    value: (have?.price ?? 0) + partner.price - bundleTip.sg.bundle.discount,
                  });
                  addBundlePartner(partner);
                }}
                style={{
                  flexShrink: 0,
                  border: "1.5px solid currentColor",
                  background: "transparent",
                  color: "inherit",
                  borderRadius: 8,
                  padding: "5px 12px",
                  fontSize: 12,
                  fontWeight: 800,
                  cursor: "pointer",
                }}
              >
                Add
              </button>
            </div>
          )}
          <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13 }}>
            <Row label="Subtotal" value={PKR(subtotal)} />
            {bundles.total > 0 && (
              <Row
                label={<span style={{ color: "var(--pill-success-fg)", fontWeight: 700 }}>Bundle savings</span>}
                value={<span style={{ color: "var(--pill-success-fg)", fontWeight: 700 }}>-{PKR(bundles.total)}</span>}
              />
            )}
            <Row
              label="Delivery"
              value={
                shipping === 0 ? (
                  <span style={{ color: "var(--pill-success-fg)", fontWeight: 700 }}>Free</span>
                ) : (
                  PKR(shipping)
                )
              }
            />
            <div style={{ height: 1, background: "var(--line)", margin: "4px 0" }} />
            <Row
              label={<span style={{ fontWeight: 800, fontSize: 15 }}>Total</span>}
              value={<span style={{ fontWeight: 800, fontSize: 18 }}>{PKR(total)}</span>}
            />
          </div>
          {subtotal > 0 && (
            <div
              style={{
                marginTop: 10,
                padding: "10px 12px",
                background: "var(--surface)",
                borderRadius: 10,
                border: "1px solid var(--line)",
              }}
            >
              {bundles.total > 0 && subtotal < FREE_SHIPPING_THRESHOLD ? (
                <div
                  style={{
                    fontSize: 12,
                    fontWeight: 700,
                    color: "var(--pill-success-fg)",
                    marginBottom: 6,
                  }}
                >
                  <span aria-hidden="true">🎉</span> Free delivery unlocked with your bundle!
                </div>
              ) : subtotal >= FREE_SHIPPING_THRESHOLD_OTHER_CITIES ? (
                <div
                  style={{
                    fontSize: 12,
                    fontWeight: 700,
                    color: "var(--pill-success-fg)",
                    marginBottom: 6,
                  }}
                >
                  <span aria-hidden="true">🎉</span> Free delivery unlocked everywhere!
                </div>
              ) : subtotal >= FREE_SHIPPING_THRESHOLD ? (
                <div
                  style={{
                    fontSize: 12,
                    fontWeight: 700,
                    color: "var(--pill-success-fg)",
                    marginBottom: 6,
                  }}
                >
                  <span aria-hidden="true">🎉</span> Free delivery in Karachi unlocked! Add{" "}
                  {PKR(FREE_SHIPPING_THRESHOLD_OTHER_CITIES - subtotal)} more for free delivery elsewhere too
                </div>
              ) : (
                <div
                  style={{
                    fontSize: 12,
                    fontWeight: 600,
                    color: "var(--text-2)",
                    marginBottom: 6,
                  }}
                >
                  Add {PKR(FREE_SHIPPING_THRESHOLD - subtotal)} more for free delivery in Karachi
                </div>
              )}
              <div
                style={{
                  height: 5,
                  background: "var(--line)",
                  borderRadius: 999,
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    height: "100%",
                    width: `${Math.min(
                      100,
                      Math.round(
                        (subtotal /
                          (subtotal >= FREE_SHIPPING_THRESHOLD
                            ? FREE_SHIPPING_THRESHOLD_OTHER_CITIES
                            : FREE_SHIPPING_THRESHOLD)) *
                          100,
                      ),
                    )}%`,
                    background:
                      subtotal >= FREE_SHIPPING_THRESHOLD
                        ? "var(--pill-success-fg)"
                        : "var(--grad)",
                    borderRadius: 999,
                    transition: "width .4s ease",
                  }}
                />
              </div>
              {gapPicks.length > 0 && (
                <div style={{ marginTop: 10 }}>
                  <div style={{ fontSize: 11.5, fontWeight: 700, color: "var(--ink-4)", marginBottom: 6 }}>
                    Quick add
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {gapPicks.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          addBundlePartner(p);
                          trackEngagementEvent("DeliveryNudgeAdd", {
                            label: p.name,
                            source: "cart",
                            productIds: [p.id],
                            extra: { gap: String(deliveryGap) },
                          });
                        }}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 6,
                          maxWidth: "100%",
                          padding: "6px 10px",
                          borderRadius: 999,
                          border: "1px solid var(--line)",
                          background: "var(--card)",
                          color: "var(--ink-2)",
                          cursor: "pointer",
                          fontFamily: "inherit",
                          fontSize: 12,
                          fontWeight: 700,
                        }}
                      >
                        <span
                          style={{
                            minWidth: 0,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          + {p.name}
                        </span>
                        <span style={{ flexShrink: 0, color: "var(--ink-4)" }}>{PKR(p.price)}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
          <Btn
            full
            size="lg"
            disabled={items.length === 0}
            onClick={() => onCheckout(items, subtotal, shipping, total)}
            style={{ marginTop: 12 }}
            iconRight={Icons.chev}
          >
            Checkout · {PKR(total)}
          </Btn>
        </div>
      </aside>
    </>
  );
}

const miniBtn: React.CSSProperties = {
  width: 30,
  height: 30,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  background: "var(--card)",
  border: "none",
  color: "var(--ink-2)",
  cursor: "pointer",
};

import { useIsMobile } from "@/hooks/use-mobile";

export function CheckoutContent({
  items: initialItems,
  shipping,
  total,
  user,
  onClose,
  onPlace,
  onUpdateCart,
  placing = false,
  push,
}: CheckoutData & {
  user: { firstName: string; lastName: string; email: string; initials: string } | null;
  onClose: () => void;
  onPlace: (d: PlacedOrderData) => void;
  placing?: boolean;
  // Lets the customer adjust qty/remove items without leaving checkout (see
  // the item-row controls in the order-summary panel below) — keeps the
  // shared cart state in sync so a reopened cart drawer or a reload agrees
  // with whatever was last edited here.
  onUpdateCart: (cart: CartLine[]) => void;
  // The app-wide toast queue from useWcm() — NOT a local useToasts() call.
  // useToasts() creates its own isolated state; the only <Toaster /> that's
  // actually rendered on screen is the one mounted once in App.tsx from the
  // shared context instance, so a locally-created queue's toasts never
  // appear. Must be passed down from a caller that has the real one.
  push: (msg: string, opts?: { tone?: string; icon?: React.ReactNode; ms?: number }) => void;
}) {
  const [step, setStep] = useState(1);
  const isMobile = useIsMobile();
  useBundlesActive();
  // Editable locally (qty stepper / remove in the order-summary panel) —
  // subtotal is always derived from this, never a stale prop, since it also
  // feeds onPlace() below (what actually gets ordered).
  const [items, setItems] = useState<CartItem[]>(initialItems);
  const subtotal = items.reduce((s, x) => s + getUnitPrice(x.p, x.size) * x.qty, 0);
  const updateItemQty = (id: string, size: string | undefined, qty: number) => {
    setItems((prev) => {
      const next =
        qty <= 0
          ? prev.filter((x) => !(x.id === id && x.size === size))
          : prev.map((x) => (x.id === id && x.size === size ? { ...x, qty } : x));
      onUpdateCart(next.map((x) => ({ id: x.id, qty: x.qty, size: x.size })));
      if (next.length === 0) onClose();
      return next;
    });
  };
  // Scroll to top on mobile when moving to the review step.
  React.useEffect(() => {
    if (isMobile && step === 2) {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }, [step, isMobile]);
  const fullName = user ? `${user.firstName}${user.lastName ? " " + user.lastName : ""}` : "";
  const [ship, setShip] = useState({
    name: fullName,
    phone: "",
    email: user ? user.email : "",
    address: "",
    // Empty on purpose: a customer who never opens the city field must not end up ordering for Karachi
    // by default. Validation below requires a city before the order can be placed.
    city: "",
    landmark: "",
  });
  // Abandoned-checkout capture: once a valid mobile number is typed, save what has been entered so far
  // (debounced, only when something changed) so staff can follow up if the order is never placed.
  // Stops once the order is being placed; the DB marks the lead "ordered" when the order lands.
  const savedLeadSig = React.useRef("");
  React.useEffect(() => {
    if (placing || !isValidPkPhone(ship.phone) || items.length === 0) return;
    const payload = {
      name: ship.name,
      phone: ship.phone,
      email: ship.email,
      address: ship.address,
      city: ship.city,
      landmark: ship.landmark,
      items: items.map((x) => ({ id: x.id, qty: x.qty, ...(x.size ? { size: x.size } : {}) })),
    };
    const sig = JSON.stringify(payload);
    if (sig === savedLeadSig.current) return;
    const t = window.setTimeout(() => {
      savedLeadSig.current = sig;
      saveCheckoutLead(payload);
    }, 1500);
    return () => window.clearTimeout(t);
  }, [ship, items, placing]);
  const [cityOptions, setCityOptions] = useState<SelectOption[]>(CITY_OPTIONS);
  // Only cities PostEx delivers to are selectable. postex_cities is mirrored
  // from PostEx's own list by the admin app; until it loads (or if it's empty
  // or the fetch fails) the short fallback list keeps checkout usable.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const supabase = await getSupabase();
      const { data, error } = await supabase
        .from("postex_cities")
        .select("name")
        .order("name", { ascending: true });
      if (cancelled || error || !data || data.length === 0) return;
      setCityOptions((data as { name: string }[]).map((row) => ({ value: row.name, label: row.name })));
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  const [pay, setPay] = useState<"cod" | "bank">("cod");
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [promo, setPromo] = useState("");
  const [promoApplied, setPromoApplied] = useState(false);
  const [promoErr, setPromoErr] = useState("");
  const [promoLoading, setPromoLoading] = useState(false);
  const [promoShake, setPromoShake] = useState(false);
  // What the applied coupon actually is, per preview_coupon's response —
  // discountAmt below is the authoritative Rs figure it returned, not
  // something recomputed client-side from a percentage.
  const [promoDiscountType, setPromoDiscountType] = useState<"flat" | "percent" | null>(null);
  const [promoDiscountValue, setPromoDiscountValue] = useState(0);
  const [promoDiscountAmt, setPromoDiscountAmt] = useState(0);
  const [copiedBankField, setCopiedBankField] = useState<"account" | "iban" | null>(null);
  const [savedAddresses, setSavedAddresses] = useState<string[]>([]);
  const [selectedQuickFill, setSelectedQuickFill] = useState<string | null>(null);

  useEffect(() => {
    try {
      const raw = localStorage.getItem("wcm_saved_addresses");
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) setSavedAddresses(parsed.filter((x) => typeof x === "string"));
    } catch {
      // ignore invalid local storage payload
    }
  }, []);
  const discountAmt = promoApplied ? promoDiscountAmt : 0;
  // Recompute delivery from the entered city so it stays in sync with what the
  // server actually charges: free only for Karachi orders over the threshold.
  // The `shipping` prop from the cart is just a pre-address estimate.
  const bundles = computeBundles(items.map((x) => ({ id: x.p.id, qty: x.qty, price: getUnitPrice(x.p, x.size) })));
  // Wheelchairs / commode chairs ship in Karachi only (place-order enforces it too).
  const karachiOnlyItems = items.filter((x) => isKarachiOnlyProduct(x.p));
  const karachiOnlyBlocked = karachiOnlyItems.length > 0 && !!ship.city.trim() && !isKarachiCity(ship.city);
  // Until a city is chosen, price delivery with the Karachi estimate (same as the cart does) so the total
  // doesn't jump to the other-cities fee before the customer has said where they live.
  const cityChosen = !!ship.city.trim();
  const effectiveShipping = computeShipping(subtotal, cityChosen ? ship.city : "Karachi", bundles.total > 0);
  const freeDeliveryMissedForCity =
    cityChosen && effectiveShipping > 0 && subtotal >= FREE_SHIPPING_THRESHOLD && !isKarachiCity(ship.city);
  const finalTotal = Math.max(0, subtotal + effectiveShipping - discountAmt - bundles.total);

  // Checkout diagnostics (local-only events, see lib/checkout-tracking.ts): one visit starts when the form is on
  // screen; the live step / cart value feed SiteExit so the admin can see how far a shopper who left had got.
  React.useEffect(() => startCheckoutSession(subtotal), []); // eslint-disable-line react-hooks/exhaustive-deps
  React.useEffect(() => {
    updateCheckoutState({ cart: finalTotal, step });
  }, [finalTotal, step]);

  const applyPromo = async () => {
    if (!promo.trim()) return;
    setPromoLoading(true);
    setPromoErr("");
    try {
      const supabase = await getSupabase();
      const { data, error } = await supabase.rpc("preview_coupon", {
        p_code: promo.trim(),
        p_subtotal: subtotal,
      });
      const result = data?.[0];
      if (!error && result?.valid) {
        setPromoApplied(true);
        setPromoDiscountType(result.discount_type as "flat" | "percent");
        setPromoDiscountValue(result.discount_value ?? 0);
        setPromoDiscountAmt(result.discount_amount ?? 0);
        setPromoErr("");
        trackCheckout("PromoTried", "valid");
        push(result.message ?? "Coupon code applied!", { tone: "green" });
      } else {
        setPromoErr(
          error
            ? "Something went wrong — try again"
            : (result?.message ?? "Invalid or expired coupon code"),
        );
        setPromoApplied(false);
        setPromoShake(true);
        trackCheckout("PromoTried", "invalid", error ? "error" : "rejected");
        push("That coupon code isn't valid", { tone: "red" });
        window.setTimeout(() => setPromoShake(false), 500);
      }
    } catch {
      setPromoErr("Something went wrong — try again");
      setPromoApplied(false);
    } finally {
      setPromoLoading(false);
    }
  };

  const validateShip = () => {
    const e: Record<string, string> = {};
    if (!ship.name.trim()) e.name = "Required";
    if (!isValidPkPhone(ship.phone)) e.phone = "Enter a valid Pakistani mobile number";
    if (!ship.address.trim()) e.address = "Required";
    if (!ship.city.trim()) e.city = "Required";
    else if (karachiOnlyBlocked) e.city = "Some items in your cart can only be delivered in Karachi";
    setErrs(e);
    for (const [field, message] of Object.entries(e)) trackCheckoutOnce(`err:${field}:${message}`, "CheckoutError", field, message);
    const firstKey = Object.keys(e)[0];
    if (firstKey) updateCheckoutState({ field: firstKey });
    if (firstKey) {
      window.setTimeout(() => {
        document
          .getElementById(`field-${firstKey}`)
          ?.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 50);
    }
    return Object.keys(e).length === 0;
  };

  const next = () => {
    if (step === 1 && !validateShip()) return;
    if (step === 1) trackCheckoutOnce("review", "CheckoutReviewReached", `Rs ${Math.round(finalTotal)}`, payLabel);
    setStep((s) => s + 1);
  };

  const payLabel = pay === "cod" ? "Cash on delivery" : "Bank transfer";

  // One line per cart line for the "allow to open" WhatsApp message (no order number exists yet; staff match by name + items).
  const allowToOpenLines = items.map(({ p, qty, size }) => `• ${qty} x ${p.name}${size ? ` (${size})` : ""}`);

  const copyBankValue = async (field: "account" | "iban", value: string) => {
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard) {
        push("Couldn't copy — please copy manually", { tone: "red" });
        return;
      }
      await navigator.clipboard.writeText(value);
      setCopiedBankField(field);
      push("Copied to clipboard");
      window.setTimeout(() => {
        setCopiedBankField((prev) => (prev === field ? null : prev));
      }, 1200);
    } catch {
      push("Couldn't copy — please copy manually", { tone: "red" });
    }
  };

  const place = () => {
    const compactAddress = `${ship.address}, ${ship.city}`.trim();
    if (compactAddress.length > 3) {
      const next = [compactAddress, ...savedAddresses.filter((x) => x !== compactAddress)].slice(
        0,
        4,
      );
      setSavedAddresses(next);
      localStorage.setItem("wcm_saved_addresses", JSON.stringify(next));
      push("Address saved for next time");
    }

    onPlace({
      ship,
      pay: payLabel,
      items,
      subtotal,
      shipping: effectiveShipping,
      total: finalTotal,
      promo_code: promoApplied ? promo.trim().toUpperCase() : undefined,
    });
  };

  return (
    <div
      style={{
        background: "var(--bg)",
        borderRadius: 20,
        width: "100%",
        maxWidth: 980,
        margin: isMobile ? "0 auto 32px" : "32px auto",
        minHeight: isMobile ? undefined : "calc(100vh - 240px)",
        display: "flex",
        flexDirection: "column",
        boxShadow: "var(--shadow-lg)",
        border: "1px solid var(--line)",
      }}
    >
      <BundleAppliedTracker
        bundles={bundles}
        nameOf={(id) => items.find((x) => x.p.id === id)?.p.name ?? id}
        source="checkout"
      />
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          padding: isMobile ? "14px 16px" : "16px 22px",
          background: "var(--card)",
          borderBottom: "1px solid var(--line)",
          position: "sticky",
          top: 0,
          zIndex: 10,
          borderRadius: "20px 20px 0 0",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: isMobile ? 10 : 14, minWidth: 0 }}>
          <div
            style={{
              fontWeight: 800,
              fontSize: isMobile ? 15 : 17,
              letterSpacing: -0.2,
              flexShrink: 0,
            }}
          >
            Checkout
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: isMobile ? 5 : 6, flexShrink: 0 }}>
            {[1, 2].map((n) => (
              <React.Fragment key={n}>
                <div
                  style={{
                    width: isMobile ? 22 : 26,
                    height: isMobile ? 22 : 26,
                    borderRadius: 99,
                    fontSize: isMobile ? 11 : 12,
                    fontWeight: 800,
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    background: step >= n ? "var(--grad)" : "var(--chip)",
                    color: step >= n ? "#fff" : "var(--ink-4)",
                    transition: "all .2s",
                    flexShrink: 0,
                  }}
                >
                  {step > n ? "✓" : n}
                </div>
                {n < 2 && (
                  <div
                    style={{
                      width: isMobile ? 16 : 32,
                      height: 2,
                      background: step > n ? "var(--green-500)" : "var(--line)",
                      flexShrink: 0,
                    }}
                  />
                )}
              </React.Fragment>
            ))}
          </div>
          <div className="wcm-co-step-label">
            {step === 1 ? "Delivery & payment" : "Review & place order"}
          </div>
        </div>
        <button
          onClick={onClose}
          style={{
            width: 34,
            height: 34,
            borderRadius: 10,
            border: "1px solid var(--line)",
            background: "var(--card)",
            cursor: "pointer",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          {Icons.close}
        </button>
      </div>

      <div
        className="wcm-checkout-cols"
        style={{
          display: "grid",
          gap: 0,
          flex: isMobile ? undefined : 1,
          overflow: isMobile ? undefined : "hidden",
        }}
      >
        <div style={{ padding: isMobile ? 14 : 24, overflowY: isMobile ? undefined : "auto" }}>
          {step === 1 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <h3 style={{ margin: 0, fontSize: 18, fontWeight: 800, letterSpacing: -0.2 }}>
                Where should we deliver?
              </h3>
              {savedAddresses.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div
                    style={{
                      fontSize: 12,
                      fontWeight: 700,
                      color: "var(--ink-3)",
                      letterSpacing: 0.2,
                    }}
                  >
                    QUICK FILL
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                    {savedAddresses.map((address) => {
                      const isSelected = address === selectedQuickFill;
                      return (
                      <button
                        key={address}
                        onClick={() => {
                          // Saved as `${street}, ${city}` (see compactAddress below), and
                          // street itself often contains commas (e.g. "Plot 191Q, Block 2,
                          // PECHS") — so the city is always the LAST segment, not the 2nd.
                          const parts = address.split(",").map((x) => x.trim());
                          const city = parts.length > 1 ? parts[parts.length - 1] : "";
                          const street = parts.length > 1 ? parts.slice(0, -1).join(", ") : address;
                          setShip({ ...ship, address: street || address, city: city || ship.city });
                          setSelectedQuickFill(address);
                        }}
                        style={{
                          border: isSelected ? "1px solid var(--blue-600)" : "1px solid var(--line)",
                          background: isSelected ? "var(--pill-info-bg)" : "var(--bg-elev)",
                          color: isSelected ? "var(--blue-700)" : "var(--ink-3)",
                          fontWeight: isSelected ? 700 : 400,
                          borderRadius: 99,
                          padding: "6px 10px",
                          fontSize: 12,
                          cursor: "pointer",
                          fontFamily: "inherit",
                          transition: "all .15s",
                        }}
                      >
                        <span>{address}</span>
                      </button>
                      );
                    })}
                  </div>
                </div>
              )}
              <div
                className="wcm-form-2"
                style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}
              >
                <TextField
                  id="field-name"
                  label="Full name"
                  value={ship.name}
                  onChange={(e) => setShip({ ...ship, name: e.target.value })}
                  onFocus={() => updateCheckoutState({ field: "name" })}
                  onBlur={() => ship.name.trim() && trackCheckoutOnce("done:name", "CheckoutFieldDone", "name")}
                  error={errs.name}
                />
                <TextField
                  id="field-phone"
                  label="Phone number"
                  type="tel"
                  inputMode="tel"
                  value={formatPkPhone(ship.phone)}
                  onChange={(e) => setShip({ ...ship, phone: pkPhoneDigits(e.target.value) })}
                  placeholder="03XX-XXXXXXX"
                  maxLength={12}
                  onFocus={() => updateCheckoutState({ field: "phone" })}
                  onBlur={() => isValidPkPhone(ship.phone) && trackCheckoutOnce("done:phone", "CheckoutFieldDone", "phone")}
                  error={errs.phone}
                />
              </div>
              <TextField
                id="field-address"
                label="Street address"
                value={ship.address}
                onChange={(e) => setShip({ ...ship, address: e.target.value })}
                onFocus={() => updateCheckoutState({ field: "address" })}
                onBlur={() => ship.address.trim() && trackCheckoutOnce("done:address", "CheckoutFieldDone", "address")}
                error={errs.address}
              />
              <div
                className="wcm-form-2"
                style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}
              >
                <div id="field-city" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <span
                    style={{
                      fontSize: 12,
                      fontWeight: 700,
                      color: "var(--ink-3)",
                      letterSpacing: 0.2,
                    }}
                  >
                    City
                  </span>
                  <Select
                    full
                    searchable
                    searchPlaceholder="Search city…"
                    emptyLabel="No matching city"
                    value={ship.city}
                    placeholder="Select city"
                    options={cityOptions}
                    onChange={(city) => {
                      setShip({ ...ship, city });
                      updateCheckoutState({ field: "city" });
                      trackCheckoutOnce("done:city", "CheckoutFieldDone", "city");
                      const fee = computeShipping(subtotal, city, bundles.total > 0);
                      trackEngagementEvent("DeliveryCityPicked", {
                        label: city,
                        source: karachiOnlyItems.length > 0 && !isKarachiCity(city) ? "blocked: Karachi-only item" : fee > 0 ? `fee Rs ${fee}` : "free delivery",
                      });
                      if (errs.city) setErrs({ ...errs, city: "" });
                    }}
                    style={{
                      padding: "11px 14px",
                      borderRadius: 11,
                      border: `1px solid ${errs.city ? "var(--pill-rose-fg)" : "var(--line)"}`,
                      background: "var(--card)",
                      color: "var(--ink)",
                      fontSize: 14,
                      boxShadow: errs.city ? "0 0 0 3px var(--pill-rose-bg)" : "none",
                    }}
                  />
                  {errs.city && (
                    <span style={{ fontSize: 12, fontWeight: 700, color: "var(--pill-rose-fg)" }}>
                      {errs.city}
                    </span>
                  )}
                </div>
                <TextField
                  label="Landmark (optional)"
                  value={ship.landmark}
                  onChange={(e) => setShip({ ...ship, landmark: e.target.value })}
                />
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 6 }}>
                <DeliveryOption
                  selected
                  title="Standard delivery 3-5 working days"
                  sub={`Across Pakistan · ${effectiveShipping === 0 ? "Free" : PKR(effectiveShipping)}`}
                  right={effectiveShipping === 0 ? "Free" : PKR(effectiveShipping)}
                />
                {karachiOnlyBlocked && (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      gap: 10,
                      background: "var(--pill-rose-bg)",
                      border: "1.5px solid var(--pill-rose-fg)",
                      borderRadius: 10,
                      padding: "10px 12px",
                      fontSize: 12.5,
                      fontWeight: 600,
                      color: "var(--pill-rose-fg)",
                      lineHeight: 1.45,
                    }}
                  >
                    <span aria-hidden="true">📍</span>
                    <span>
                      {karachiOnlyItems.map((x) => x.p.name).join(", ")} can only be delivered in Karachi. Remove{" "}
                      {karachiOnlyItems.length > 1 ? "them" : "it"} from your cart to deliver to{" "}
                      {ship.city.trim()}, or change the city to Karachi.
                    </span>
                  </div>
                )}
                {freeDeliveryMissedForCity && (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      gap: 10,
                      background: "var(--pill-warn-bg)",
                      border: "1.5px solid var(--pill-warn-fg)",
                      borderRadius: 10,
                      padding: "10px 12px",
                    }}
                  >
                    <span
                      style={{
                        flexShrink: 0,
                        display: "inline-flex",
                        color: "var(--pill-warn-fg)",
                        marginTop: 1,
                      }}
                    >
                      {Icons.truck}
                    </span>
                    <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--pill-warn-fg)", lineHeight: 1.45 }}>
                      Add {PKR(FREE_SHIPPING_THRESHOLD_OTHER_CITIES - subtotal)} more to get{" "}
                      <strong style={{ fontWeight: 800 }}>FREE delivery</strong> to{" "}
                      {ship.city.trim() || "this city"} — orders over{" "}
                      {PKR(FREE_SHIPPING_THRESHOLD_OTHER_CITIES)} ship free. A{" "}
                      {PKR(SHIPPING_COST_OTHER_CITIES)} delivery fee currently applies.
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
          {step === 1 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 14, marginTop: 24, paddingTop: 20, borderTop: "1px solid var(--line)" }}>
              <h3 style={{ margin: 0, fontSize: 18, fontWeight: 800, letterSpacing: -0.2 }}>
                How would you like to pay?
              </h3>
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <PayOption
                  selected={pay === "cod"}
                  onClick={() => {
                    if (pay !== "cod") trackCheckout("PaymentMethodPicked", "Cash on delivery");
                    setPay("cod");
                  }}
                  icon={Icons.cash}
                  title="Cash on delivery"
                  sub="Pay when your order arrives"
                />
                <PayOption
                  selected={pay === "bank"}
                  onClick={() => {
                    if (pay !== "bank") trackCheckout("PaymentMethodPicked", "Bank transfer");
                    setPay("bank");
                  }}
                  icon={Icons.card}
                  title="Bank transfer"
                  sub="Transfer before dispatch · account details below"
                />
              </div>
              {pay === "bank" && (
                <Section style={{ padding: 18, marginTop: 2 }}>
                  <div
                    style={{
                      fontSize: 11,
                      fontWeight: 700,
                      color: "var(--ink-4)",
                      letterSpacing: 0.4,
                      textTransform: "uppercase",
                      marginBottom: 10,
                    }}
                  >
                    Bank account details
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13 }}>
                    {[
                      ["Bank", "MCB Islamic Bank"],
                      ["Account title", "DROXLABS LLP"],
                      ["Account number", "2691006549640001"],
                      ["Branch", "Electronic Market Branch"],
                      ["Branch code", "269"],
                      ["IBAN", "PK92MCIB2691006549640001"],
                    ].map(([label, value]) => (
                      <div key={label} className="wcm-bank-row">
                        <span className="wcm-bank-label">{label}</span>
                        <span
                          className="wcm-bank-value"
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 6,
                            fontWeight: 700,
                            fontFamily: "monospace",
                          }}
                        >
                          {value}
                          {(label === "Account number" || label === "IBAN") && (
                            <button
                              type="button"
                              onClick={() =>
                                copyBankValue(label === "IBAN" ? "iban" : "account", value)
                              }
                              aria-label={`Copy ${label}`}
                              title={
                                copiedBankField === (label === "IBAN" ? "iban" : "account")
                                  ? "Copied"
                                  : `Copy ${label}`
                              }
                              style={{
                                width: 20,
                                height: 20,
                                flexShrink: 0,
                                borderRadius: 6,
                                border: "1px solid var(--line)",
                                background: "var(--card)",
                                color:
                                  copiedBankField === (label === "IBAN" ? "iban" : "account")
                                    ? "var(--green-700)"
                                    : "var(--ink-3)",
                                display: "inline-flex",
                                alignItems: "center",
                                justifyContent: "center",
                                cursor: "pointer",
                                padding: 0,
                              }}
                            >
                              <span
                                style={{
                                  display: "inline-flex",
                                  transform: "scale(0.72)",
                                  lineHeight: 0,
                                }}
                              >
                                {Icons.copy}
                              </span>
                            </button>
                          )}
                        </span>
                      </div>
                    ))}
                  </div>
                  <div
                    style={{
                      marginTop: 12,
                      padding: "9px 12px",
                      borderRadius: 10,
                      background: "var(--pill-info-bg)",
                      color: "var(--blue-700)",
                      fontSize: 12,
                      fontWeight: 600,
                    }}
                  >
                    Please include your phone number or name as the transfer reference.
                  </div>
                </Section>
              )}
              <AllowToOpenButton
                lines={allowToOpenLines}
                name={ship.name}
                city={ship.city}
                source="checkout form"
              />
            </div>
          )}
          {step === 2 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <h3 style={{ margin: 0, fontSize: 18, fontWeight: 800, letterSpacing: -0.2 }}>
                Review your order
              </h3>
              <Section style={{ padding: isMobile ? 12 : 16 }}>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "flex-start",
                    gap: 10,
                  }}
                >
                  <div>
                    <div
                      style={{
                        fontSize: 11,
                        color: "var(--ink-4)",
                        fontWeight: 700,
                        letterSpacing: 0.4,
                        textTransform: "uppercase",
                      }}
                    >
                      Deliver to
                    </div>
                    <div style={{ fontSize: 14, fontWeight: 700, marginTop: 3 }}>{ship.name}</div>
                    <div style={{ fontSize: 13, color: "var(--ink-3)", lineHeight: 1.5 }}>
                      {ship.address}, {ship.city}
                      {ship.landmark ? ` · ${ship.landmark}` : ""}
                      <br />
                      {formatPkPhone(ship.phone)}
                    </div>
                  </div>
                  <button onClick={() => setStep(1)} style={editLink}>
                    Edit
                  </button>
                </div>
              </Section>
              <Section style={{ padding: isMobile ? 12 : 16 }}>
                <div>
                  <div
                    style={{
                      fontSize: 11,
                      color: "var(--ink-4)",
                      fontWeight: 700,
                      letterSpacing: 0.4,
                      textTransform: "uppercase",
                    }}
                  >
                    Payment
                  </div>
                  <div style={{ fontSize: 14, fontWeight: 700, marginTop: 3 }}>{payLabel}</div>
                </div>
                <AllowToOpenButton
                  lines={allowToOpenLines}
                  name={ship.name}
                  city={ship.city}
                  source="checkout review"
                />
              </Section>
              <Section style={{ padding: isMobile ? 12 : 16 }}>
                <div
                  style={{
                    fontSize: 11,
                    color: "var(--ink-4)",
                    fontWeight: 700,
                    letterSpacing: 0.4,
                    textTransform: "uppercase",
                    marginBottom: 10,
                  }}
                >
                  Items ({items.length})
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {items.map(({ p, qty, size }) => (
                    <div
                      key={`${p.id}-${size || "default"}`}
                      style={{
                        display: "grid",
                        gridTemplateColumns: "44px 1fr auto",
                        gap: 10,
                        alignItems: "center",
                      }}
                    >
                      <div style={{ width: 44, height: 44, borderRadius: 8, overflow: "hidden" }}>
                        <ProductImage product={p} />
                      </div>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 13, fontWeight: 700, lineHeight: 1.3 }}>
                          {p.name}
                        </div>
                        <div style={{ fontSize: 12, color: "var(--ink-4)" }}>
                          Qty {qty}
                          {size ? ` · Selection ${size}` : ""}
                          {p.brand ? ` · ${p.brand}` : ""}
                        </div>
                      </div>
                      <div style={{ fontWeight: 700, fontSize: 13 }}>
                        {PKR(getUnitPrice(p, size) * qty)}
                      </div>
                    </div>
                  ))}
                </div>
              </Section>
            </div>
          )}
        </div>

        <div
          className="wcm-co-summary"
          style={{
            padding: isMobile ? 14 : 24,
            background: "var(--card)",
            overflowY: "auto",
            display: "flex",
            flexDirection: "column",
          }}
        >
          <div
            style={{
              fontSize: 11,
              color: "var(--ink-4)",
              fontWeight: 700,
              letterSpacing: 0.4,
              textTransform: "uppercase",
              marginBottom: 10,
            }}
          >
            Order summary
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 18, marginBottom: 14 }}>
            {items.map(({ p, qty, size }) => (
              <div
                key={`${p.id}-${size || "default"}`}
                style={{ display: "flex", justifyContent: "space-between", gap: 10, fontSize: 13 }}
              >
                <div style={{ width: 44, height: 44, borderRadius: 8, overflow: "hidden", flexShrink: 0 }}>
                  <ProductImage product={p} />
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ color: "var(--ink-2)" }}>
                    {p.name}
                    {size ? <span style={{ color: "var(--ink-4)" }}>{` (${size})`}</span> : null}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 4 }}>
                    <div
                      style={{
                        display: "inline-flex",
                        border: "1px solid var(--line)",
                        borderRadius: 8,
                        overflow: "hidden",
                      }}
                    >
                      <button
                        onClick={() => updateItemQty(p.id, size, qty - 1)}
                        style={{ ...miniBtn, width: 22, height: 22 }}
                        aria-label={`Decrease quantity of ${p.name}`}
                      >
                        {Icons.minus}
                      </button>
                      <span
                        style={{
                          width: 22,
                          lineHeight: "22px",
                          textAlign: "center",
                          fontWeight: 700,
                          fontSize: 12,
                        }}
                      >
                        {qty}
                      </span>
                      <button
                        onClick={() => updateItemQty(p.id, size, qty + 1)}
                        style={{ ...miniBtn, width: 22, height: 22, opacity: qty >= MAX_QTY_PER_PRODUCT ? 0.5 : 1 }}
                        disabled={qty >= MAX_QTY_PER_PRODUCT}
                        aria-label={`Increase quantity of ${p.name}`}
                      >
                        {Icons.plus}
                      </button>
                    </div>
                    <button
                      onClick={() => updateItemQty(p.id, size, 0)}
                      aria-label={`Remove ${p.name}`}
                      style={{
                        width: 22,
                        height: 22,
                        borderRadius: 7,
                        border: "1px solid var(--line)",
                        background: "var(--card)",
                        color: "var(--ink-4)",
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <span style={{ display: "inline-flex", transform: "scale(0.75)", lineHeight: 0 }}>
                        {Icons.trash}
                      </span>
                    </button>
                  </div>
                </div>
                <span style={{ fontWeight: 700, flexShrink: 0 }}>{PKR(getUnitPrice(p, size) * qty)}</span>
              </div>
            ))}
          </div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "9px 12px",
              borderRadius: 10,
              marginBottom: 12,
              background: subtotal >= REWARD_COUPON_THRESHOLD ? "var(--pill-success-bg)" : "var(--pill-warn-bg)",
              color: subtotal >= REWARD_COUPON_THRESHOLD ? "var(--pill-success-fg)" : "var(--pill-warn-fg)",
              fontSize: 12,
              fontWeight: 600,
            }}
          >
            {subtotal >= REWARD_COUPON_THRESHOLD ? (
              <span>
                <span aria-hidden="true">🎉</span> You'll get a Rs {REWARD_COUPON_DISCOUNT} coupon for your
                next order!
              </span>
            ) : (
              <span>
                <span aria-hidden="true">🎁</span> Add {PKR(REWARD_COUPON_THRESHOLD - subtotal)} more to earn a
                Rs {REWARD_COUPON_DISCOUNT} coupon for your next order
              </span>
            )}
          </div>
          <div style={{ height: 1, background: "var(--line)", margin: "4px 0 12px" }} />
          <Row label="Subtotal" value={PKR(subtotal)} />
          {bundles.total > 0 && (
            <>
              <div style={{ height: 6 }} />
              <Row
                label={<span style={{ color: "var(--pill-success-fg)", fontWeight: 700 }}>Bundle savings</span>}
                value={<span style={{ color: "var(--pill-success-fg)", fontWeight: 700 }}>-{PKR(bundles.total)}</span>}
              />
            </>
          )}
          <div style={{ height: 6 }} />
          <Row
            label="Delivery"
            value={
              effectiveShipping === 0 ? (
                <span style={{ color: "var(--pill-success-fg)", fontWeight: 700 }}>Free</span>
              ) : (
                PKR(effectiveShipping)
              )
            }
          />
          {discountAmt > 0 && (
            <>
              <div style={{ height: 6 }} />
              <Row
                label={
                  <span style={{ color: "var(--pill-success-fg)", fontWeight: 700 }}>
                    {`Coupon (${promoDiscountType === "flat" ? `${PKR(promoDiscountValue)} off` : `${promoDiscountValue}% off`})`}
                  </span>
                }
                value={
                  <span style={{ color: "var(--pill-success-fg)", fontWeight: 700 }}>
                    -{PKR(discountAmt)}
                  </span>
                }
              />
            </>
          )}
          <div style={{ height: 1, background: "var(--line)", margin: "12px 0" }} />
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
            <span style={{ fontSize: 13, color: "var(--ink-3)", fontWeight: 700 }}>Total</span>
            <span style={{ fontSize: 24, fontWeight: 800, letterSpacing: -0.4 }}>
              {PKR(finalTotal)}
            </span>
          </div>
          <style>{`@keyframes wcmPromoShake{0%,100%{transform:translateX(0)}20%{transform:translateX(-5px)}40%{transform:translateX(5px)}60%{transform:translateX(-4px)}80%{transform:translateX(4px)}}`}</style>
          <div style={{ marginTop: 14, display: "flex", gap: 8 }}>
            <div
              style={{
                flex: 1,
                position: "relative",
                animation: promoShake ? "wcmPromoShake .45s ease" : undefined,
              }}
            >
              <input
                placeholder="Coupon code"
                value={promo}
                onChange={(e) => {
                  setPromo(e.target.value);
                  setPromoApplied(false);
                  setPromoErr("");
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !promoApplied && !promoLoading) void applyPromo();
                }}
                disabled={promoApplied || promoLoading}
                style={{
                  width: "100%",
                  padding: "9px 12px",
                  borderRadius: 10,
                  border: `1px solid ${promoErr ? "var(--pill-rose-fg)" : promoApplied ? "var(--green-500)" : "var(--line)"}`,
                  background: "var(--bg-elev)",
                  fontSize: 13,
                  fontFamily: "inherit",
                  outline: "none",
                  color: promoApplied ? "var(--pill-success-fg)" : "var(--ink)",
                  boxShadow: promoErr ? "0 0 0 3px var(--pill-rose-bg)" : undefined,
                  transition: "border-color .2s, box-shadow .2s",
                }}
              />
              {promoErr && (
                <div
                  style={{
                    fontSize: 12,
                    fontWeight: 600,
                    color: "var(--pill-rose-fg)",
                    marginTop: 4,
                  }}
                >
                  {promoErr}
                </div>
              )}
              {promoApplied && (
                <div
                  style={{
                    fontSize: 12,
                    fontWeight: 600,
                    color: "var(--pill-success-fg)",
                    marginTop: 4,
                  }}
                >
                  ✓ Applied!
                </div>
              )}
            </div>
            <button
              onClick={
                promoApplied
                  ? () => {
                      setPromoApplied(false);
                      setPromo("");
                      setPromoErr("");
                      setPromoDiscountType(null);
                      setPromoDiscountValue(0);
                      setPromoDiscountAmt(0);
                    }
                  : () => void applyPromo()
              }
              disabled={promoLoading || (!promoApplied && !promo.trim())}
              style={{
                padding: "9px 14px",
                borderRadius: 10,
                border: "1px solid var(--line)",
                background: promoApplied ? "var(--pill-success-bg)" : "var(--card)",
                color: promoApplied ? "var(--pill-success-fg)" : "var(--ink-2)",
                fontWeight: 700,
                fontSize: 13,
                cursor:
                  promoLoading || (!promoApplied && !promo.trim()) ? "not-allowed" : "pointer",
                whiteSpace: "nowrap",
                opacity: promoLoading || (!promoApplied && !promo.trim()) ? 0.6 : 1,
                transition: "opacity .15s",
                minWidth: 66,
              }}
            >
              {promoLoading ? "…" : promoApplied ? "Remove" : "Apply"}
            </button>
          </div>
          <div style={{ flex: 1 }} />
          <div style={{ display: "flex", gap: 10, marginTop: 18 }}>
            {step > 1 && (
              <Btn
                variant="outline"
                onClick={() => setStep((s) => s - 1)}
                icon={Icons.chevL}
                style={{ flexShrink: 0 }}
              >
                Back
              </Btn>
            )}
            {step < 2 ? (
              <Btn full size="lg" onClick={next} iconRight={Icons.chev} style={{ flex: 1 }}>
                Continue
              </Btn>
            ) : (
              <Btn
                full
                size="lg"
                onClick={place}
                icon={Icons.check}
                disabled={placing}
                style={{ flex: 1 }}
              >
                {placing ? "Placing…" : "Place order"}
              </Btn>
            )}
          </div>
          <div style={{ fontSize: 11, color: "var(--ink-4)", textAlign: "center", marginTop: 10 }}>
            By placing this order, you agree to Wellcare Mart's terms.
          </div>
        </div>
      </div>
      <div className="wcm-co-sticky-cta">
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 10, fontWeight: 700, color: "var(--ink-4)", textTransform: "uppercase", letterSpacing: 0.4 }}>
            Total
          </div>
          <div style={{ fontSize: 16, fontWeight: 800, letterSpacing: -0.3 }}>{PKR(finalTotal)}</div>
        </div>
        <Btn
          size="lg"
          onClick={step < 2 ? next : place}
          disabled={step === 2 && placing}
          iconRight={step < 2 ? Icons.chev : undefined}
          icon={step === 2 ? Icons.check : undefined}
          style={{ flexShrink: 0 }}
        >
          {step < 2 ? "Continue" : placing ? "Placing…" : "Place order"}
        </Btn>
      </div>
    </div>
  );
}

const editLink: React.CSSProperties = {
  background: "none",
  border: "none",
  color: "var(--blue-700)",
  fontWeight: 700,
  fontSize: 13,
  cursor: "pointer",
  padding: 0,
};

function DeliveryOption({
  title,
  sub,
  right,
  selected,
  onClick,
}: {
  title: string;
  sub: string;
  right?: string;
  selected?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      onClick={onClick}
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        padding: "12px 14px",
        borderRadius: 12,
        background: "var(--card)",
        border: selected ? "2px solid var(--green-600)" : "1px solid var(--line)",
        cursor: "pointer",
        textAlign: "left",
        fontFamily: "inherit",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <div
          style={{
            width: 18,
            height: 18,
            borderRadius: 99,
            border: selected ? "2px solid var(--green-600)" : "2px solid var(--line)",
            background: selected ? "var(--green-600)" : "var(--card)",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {selected && (
            <span style={{ width: 7, height: 7, borderRadius: 99, background: "var(--card)" }} />
          )}
        </div>
        <div>
          <div style={{ fontSize: 14, fontWeight: 700 }}>{title}</div>
          <div style={{ fontSize: 12, color: "var(--ink-4)" }}>{sub}</div>
        </div>
      </div>
      <div style={{ fontWeight: 700, fontSize: 13, color: "var(--ink-2)" }}>{right}</div>
    </button>
  );
}

/**
 * Always-visible checkout button: opens WhatsApp with a ready message asking the shop to allow the customer to open
 * the parcel before paying. Pressing it also marks the order placed from this checkout "Allow to open" (staff can
 * untick it before booking). Fires the usual Contact event plus the local-only AllowToOpenRequested event for the admin feeds.
 */
function AllowToOpenButton({
  lines,
  name,
  city,
  source,
}: {
  lines: string[];
  name: string;
  city: string;
  source: string;
}) {
  const phone = (import.meta.env.WHATSAPP_NUMBER || "923442345500").replace(/\D/g, "");
  const onClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    const who = name.trim();
    const where = city.trim();
    const message =
      "Assalam o Alaikum Wellcare Mart! " +
      (who ? `Main ${who}${where ? ` (${where})` : ""} hoon. ` : "") +
      "Mujhe apne order ka parcel payment se pehle khol kar check karne ki ijazat (allow to open) chahiye." +
      (lines.length > 0 ? `\n${lines.join("\n")}` : "");
    e.currentTarget.href = `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
    rememberAllowToOpenAsked();
    trackMetaEvent("Contact");
    trackEngagementEvent("AllowToOpenRequested", {
      label: "Asked to open the parcel before paying",
      source,
      ...(where ? { extra: { city: where } } : {}),
    });
  };
  return (
    <a
      href={`https://wa.me/${phone}`}
      target="_blank"
      rel="noopener noreferrer"
      onClick={onClick}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 12,
        padding: "11px 14px",
        marginTop: 12,
        borderRadius: 12,
        background: "var(--card)",
        border: "1px solid var(--line)",
        textDecoration: "none",
        fontFamily: "inherit",
      }}
    >
      <span
        style={{
          width: 34,
          height: 34,
          flexShrink: 0,
          borderRadius: 99,
          background: "#25D366",
          color: "#fff",
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {Icons.whatsapp}
      </span>
      <span style={{ display: "flex", flexDirection: "column", gap: 1, minWidth: 0 }}>
        <span style={{ fontSize: 13, fontWeight: 600, color: "var(--ink)", lineHeight: 1.35 }}>
          Payment se pehle parcel khol kar dekhna chahte hain?
        </span>
        <span style={{ fontSize: 12, color: "var(--ink-4)", lineHeight: 1.35 }}>
          WhatsApp par “allow to open” ke liye humse poochein
        </span>
      </span>
    </a>
  );
}

function PayOption({
  icon,
  title,
  sub,
  selected,
  onClick,
}: {
  icon: React.ReactNode;
  title: string;
  sub: string;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 12,
        padding: "14px 16px",
        borderRadius: 12,
        background: "var(--card)",
        border: selected ? "2px solid var(--green-600)" : "1px solid var(--line)",
        cursor: "pointer",
        textAlign: "left",
        fontFamily: "inherit",
        boxShadow: selected ? "0 0 0 4px var(--pill-success-bg)" : "none",
        transition: "all .15s",
      }}
    >
      <div
        style={{
          width: 42,
          height: 42,
          borderRadius: 11,
          background: "var(--grad-soft)",
          color: "var(--blue-700)",
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {icon}
      </div>
      <div style={{ flex: 1 }}>
        <div style={{ fontSize: 14, fontWeight: 700 }}>{title}</div>
        <div style={{ fontSize: 12, color: "var(--ink-4)" }}>{sub}</div>
      </div>
      <div
        style={{
          width: 20,
          height: 20,
          borderRadius: 99,
          border: selected ? "2px solid var(--green-600)" : "2px solid var(--line)",
          background: selected ? "var(--green-600)" : "var(--card)",
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {selected && (
          <span style={{ width: 8, height: 8, borderRadius: 99, background: "var(--card)" }} />
        )}
      </div>
    </button>
  );
}
