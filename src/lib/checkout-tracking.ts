// Checkout diagnostics: local-only engagement events (logged to meta_events for the admin
// "Abandoned Checkouts" page and the live feeds, NEVER sent to Meta) that show where and why a
// shopper stops inside checkout. The one typed thing logged is what a shopper put in the name,
// phone, address and city fields (detail.typed), so the team can see it live. Also keeps the checkout's live state so SiteExit (page hidden or
// closed) can say how far the shopper got.
import { trackEngagementEvent, type EngagementEventName } from "@/lib/meta-pixel";

type CheckoutState = { step: number; field: string; cart: number };

let state: CheckoutState | null = null;
const sent = new Set<string>();
let jsErrors = 0;
let pageStartedAt = 0;
let openedFromCart = false;

/** Called when the /checkout page mounts, before the catalog / form are ready. */
export function markCheckoutPageStart(fromCart: boolean) {
  pageStartedAt = Date.now();
  openedFromCart = fromCart;
}

/** Live checkout state for SiteExit; null when the shopper is not in checkout. */
export function getCheckoutState(): CheckoutState | null {
  return state;
}

export function updateCheckoutState(patch: Partial<CheckoutState>) {
  if (state) state = { ...state, ...patch };
}

export function trackCheckout(name: EngagementEventName, label: string, source?: string, typed?: string) {
  trackEngagementEvent(name, {
    label: label.slice(0, 150),
    ...(source ? { source: source.slice(0, 150) } : {}),
    ...(typed ? { extra: { typed: typed.slice(0, 200) } } : {}),
  });
}

/** At most once per checkout visit for the same key (e.g. a field finished, a validation message). */
export function trackCheckoutOnce(key: string, name: EngagementEventName, label: string, source?: string) {
  if (sent.has(key)) return;
  sent.add(key);
  trackCheckout(name, label, source);
}

/** A finished form field and what was typed in it; logged again only if the value changes. */
export function trackCheckoutField(label: string, value: string) {
  const typed = value.trim();
  const key = `done:${label}:${typed}`;
  if (!typed || sent.has(key)) return;
  sent.add(key);
  trackCheckout("CheckoutFieldDone", label, undefined, typed);
}

/**
 * Starts a checkout visit once the form is on screen: records how long the page took to get
 * there and watches for script errors while the shopper is in checkout (max 3 per visit).
 * Returns the cleanup that ends the visit.
 */
export function startCheckoutSession(initialCart: number): () => void {
  state = { step: 1, field: "", cart: initialCart };
  sent.clear();
  jsErrors = 0;
  if (pageStartedAt) {
    const seconds = (Date.now() - pageStartedAt) / 1000;
    trackCheckout("CheckoutLoadTime", `${seconds.toFixed(1)}s`, openedFromCart ? "from cart" : "direct load");
  }
  const report = (message: string) => {
    if (jsErrors >= 3) return;
    jsErrors += 1;
    trackCheckout("CheckoutJsError", message || "unknown error", "checkout");
  };
  const onError = (e: ErrorEvent) => report(String(e.message || ""));
  const onRejection = (e: PromiseRejectionEvent) => report(String((e.reason && (e.reason.message ?? e.reason)) || ""));
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  return () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
    state = null;
  };
}
