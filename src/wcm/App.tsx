import React, { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { Icons, WellcareWordmark } from "./icons";
import { Pill, ProductImageFallback } from "./ui";
import { useWcm, WcmProvider, type CheckoutState } from "./context";
import {
  type Product,
  getProductBadge,
  getProductSeoPathSegment,
  resolveProductIdFromParam,
  getUnitPrice,
  computeShipping,
  computeBundles,
  BUNDLES,
  BUNDLE_DEALS_END_MS,
  PKR,
} from "./data";
import { getSupabase } from "@/integrations/supabase/client";
import { SITE_URL } from "@/lib/seo";
import { trackEngagementEvent, trackMetaEvent } from "@/lib/meta-pixel";
import { trackCheckoutClick } from "@/lib/checkout-events";
import { CartFlyer } from "./cart-fly";
import { CompareModalHost, CompareTray } from "./compare";
import { VoiceSearchButton } from "./voice-search";
import { TextSizeButton, TextSizeRow } from "./text-size";
import { useBundlesActive } from "./bundle-clock";
import { initSiteExitTracking } from "@/lib/siteExit";
import { useIsMobile } from "@/hooks/use-mobile";

const CartDrawer = lazy(() => import("./cart").then((m) => ({ default: m.CartDrawer })));
const OrderSuccess = lazy(() => import("./orders").then((m) => ({ default: m.OrderSuccess })));
const AuthModal = lazy(() => import("./auth").then((m) => ({ default: m.AuthModal })));

export function App() {
  return (
    <WcmProvider>
      <AppLayout />
    </WcmProvider>
  );
}

function AppLayout() {
  const {
    theme,
    toggleTheme,
    user,
    isAdmin,
    setUser,
    authOpen,
    setAuthOpen,
    onSignOut,
    cart,
    setCart,
    removeFromCart,
    cartOpen,
    setCartOpen,
    cartCount,
    wishlist,
    setCheckoutData,
    successOrder,
    setSuccessOrder,
    push,
    Toaster,
    products,
  } = useWcm();

  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const lastTrackedPathRef = useRef<string | null>(null);

  // Cart drawer opened with something in it: pairs with InitiateCheckout (the Checkout click) to show how many
  // shoppers look at their cart and don't go on. Local-only, one event per opening.
  useEffect(() => {
    if (!cartOpen || cart.length === 0) return;
    const names = cart.map((line) => products.find((p) => p.id === line.id)?.name ?? line.id);
    trackEngagementEvent("CartOpened", {
      label: `${cart.length} item${cart.length === 1 ? "" : "s"}: ${names.slice(0, 2).join(", ")}${names.length > 2 ? "…" : ""}`,
      source: pathname || "",
      productIds: cart.map((line) => line.id),
    });
  }, [cartOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  // Prevent modal stacking — cart and auth are mutually exclusive
  useEffect(() => { if (cartOpen) setAuthOpen(false); }, [cartOpen]);
  useEffect(() => { if (authOpen) setCartOpen(false); }, [authOpen]);

  // Close cart on route change
  useEffect(() => { setCartOpen(false); }, [pathname]);

  // "Left the site" event (page hidden/closed) with the visitor's active time.
  useEffect(() => initSiteExitTracking(), []);

  // A layout effect on purpose: React runs every layout effect of a commit before any
  // passive effect, and child effects before parent ones. As a passive effect here,
  // PageView fired AFTER the product page's ViewContent whenever the catalog was
  // already loaded (in-app navigation), so the feed showed "viewed product" before
  // "viewed page" for about 1 in 5 visits.
  useLayoutEffect(() => {
    if (!pathname) return;
    if (lastTrackedPathRef.current === pathname) return;
    lastTrackedPathRef.current = pathname;
    trackMetaEvent("PageView");
  }, [pathname]);

  const goCheckout = (items: any[], subtotal: number, shipping: number, total: number) => {
    // InitiateCheckout is fired here, on the click — not when the checkout page loads.
    trackCheckoutClick(items, total, user?.email);
    setCartOpen(false);
    setCheckoutData({ items, subtotal, shipping, total });
    navigate({ to: "/checkout" });
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        minHeight: "100vh",
        width: "100%",
        maxWidth: "100%",
      }}
    >
      <Header
        theme={theme}
        toggleTheme={toggleTheme}
        cartCount={cartCount}
        onCartOpen={() => setCartOpen(true)}
        cartOpen={cartOpen}
        authOpen={authOpen}
        user={user}
        isAdmin={isAdmin}
        onSignIn={() => setAuthOpen(true)}
        onSignOut={onSignOut}
      />
      <main
        className="wcm-main wcm-zoomable"
        style={{ width: "100%", maxWidth: 1240, margin: "0 auto", flex: 1 }}
      >
        <Outlet />
      </main>
      <Footer />
      <BottomNav
        cartCount={cartCount}
        cartOpen={cartOpen}
        onCartOpen={() => setCartOpen(true)}
        onCartClose={() => setCartOpen(false)}
      />
      <WhatsAppFloatingChat />
      <CartFlyer />
      <CompareTray />
      <CompareModalHost />

      <Suspense fallback={null}>
        <CartDrawer
          open={cartOpen}
          cart={cart}
          products={products}
          setCart={setCart}
          onRemove={removeFromCart}
          onClose={() => setCartOpen(false)}
          onCheckout={goCheckout}
        />
        {successOrder && (
          <OrderSuccess
            order={successOrder}
            onClose={() => setSuccessOrder(null)}
            onView={() => {
              const o = successOrder!;
              setSuccessOrder(null);
              navigate({ to: "/orders/$orderId", params: { orderId: o.id } });
            }}
          />
        )}
        {authOpen && (
          <AuthModal
            onClose={() => setAuthOpen(false)}
            notify={push}
            onSignIn={(u) => {
              setUser(u);
              setAuthOpen(false);
              push(`Welcome, ${u.firstName}!`);
            }}
          />
        )}
      </Suspense>
      <Toaster />
    </div>
  );
}

// If the user is on a product detail page, resolve which product so the
// WhatsApp inquiry names it instead of the generic "your products" text.
function getCurrentProductFromPath(pathname: string, products: Product[]): Product | undefined {
  if (!pathname.startsWith("/products/")) return undefined;
  const rawParam = decodeURIComponent(pathname.slice("/products/".length).split("/")[0]);
  const resolvedId = resolveProductIdFromParam(rawParam, products);
  return resolvedId ? products.find((p) => p.id === resolvedId) : undefined;
}

function buildWhatsappInquiryMessage(product: Product | undefined, products: Product[]): string {
  if (!product) return "Hi, I'd like to inquire about your products.";
  // Build from the canonical production domain (not window.location.href) so the
  // link stays linkifiable by WhatsApp even when tested from localhost or a preview URL.
  const url = `${SITE_URL}/products/${getProductSeoPathSegment(product, products)}`;
  return `Hi, I'd like to inquire about *${product.name}*.\n${url}`;
}

type CheckoutLine = { id: string; qty: number; size?: string; p: Product };

// On the checkout page, prefer the exact snapshot the user is reviewing
// (context.checkoutData, set when "Checkout" is tapped from the cart drawer).
// After a page reload that snapshot is gone, so fall back to recomputing it
// from the persisted cart against the live catalog — mirrors the fallback in
// routes/checkout.tsx so the WhatsApp message always matches what's on screen.
function resolveCheckoutSnapshot(
  checkoutData: CheckoutState | null,
  cart: { id: string; qty: number; size?: string }[],
  products: Product[],
  productsLoaded: boolean,
): CheckoutState | null {
  if (checkoutData) return checkoutData;
  if (!productsLoaded || cart.length === 0) return null;
  const items: CheckoutLine[] = cart
    .map((line) => ({ ...line, p: products.find((p) => p.id === line.id) }))
    .filter((item): item is CheckoutLine => Boolean(item.p));
  if (items.length === 0) return null;
  const subtotal = items.reduce((sum, item) => sum + getUnitPrice(item.p, item.size) * item.qty, 0);
  const bundles = computeBundles(items.map((item) => ({ id: item.p.id, qty: item.qty, price: getUnitPrice(item.p, item.size) })));
  const shipping = computeShipping(subtotal, "Karachi", bundles.total > 0);
  return { items, subtotal, shipping, total: subtotal + shipping - bundles.total };
}

function buildCartWhatsappMessage(snapshot: CheckoutState): string {
  const lines = snapshot.items.map((item: Partial<CheckoutLine>) => {
    const name = item.p?.name ?? "Item";
    const qty = item.qty ?? 1;
    const size = item.size ? ` (${item.size})` : "";
    const lineTotal = item.p ? getUnitPrice(item.p, item.size) * qty : 0;
    return `• ${qty} x ${name}${size} — ${PKR(lineTotal)}`;
  });
  return [
    "Hi, I'd like help with my order:",
    "",
    ...lines,
    "",
    `Subtotal: ${PKR(snapshot.subtotal)}`,
    snapshot.shipping > 0 ? `Delivery: ${PKR(snapshot.shipping)}` : "Delivery: Free",
    `Total: ${PKR(snapshot.total)}`,
    "",
    `${SITE_URL}/checkout`,
  ].join("\n");
}

function WhatsAppFloatingChat() {
  const phone = import.meta.env.WHATSAPP_NUMBER || "923442345500";
  const { products, cart, productsLoaded, checkoutData } = useWcm();
  const isMobile = useIsMobile();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const isProductDetail = pathname.startsWith("/products/");
  const isCheckout = pathname.startsWith("/checkout");
  const checkoutSnapshot = isCheckout
    ? resolveCheckoutSnapshot(checkoutData, cart, products, productsLoaded)
    : null;
  const currentProduct = getCurrentProductFromPath(pathname, products);
  const message = checkoutSnapshot
    ? buildCartWhatsappMessage(checkoutSnapshot)
    : buildWhatsappInquiryMessage(currentProduct, products);

  // Fade out while the user is actively scrolling so the fixed button doesn't
  // sit on top of product-card tap targets (heart / add buttons) mid-scroll.
  const [scrolling, setScrolling] = useState(false);
  useEffect(() => {
    if (!isMobile) return;
    let timer: ReturnType<typeof setTimeout>;
    const onScroll = () => {
      setScrolling(true);
      clearTimeout(timer);
      timer = setTimeout(() => setScrolling(false), 350);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      clearTimeout(timer);
    };
  }, [isMobile]);

  const openWhatsApp = () => {
    const cleanPhone = phone.replace(/\D/g, "");
    const url = `https://wa.me/${cleanPhone}?text=${encodeURIComponent(message)}`;
    trackMetaEvent("Contact");
    window.open(url, "_blank", "noopener,noreferrer");
  };

  // On the product detail page, a sticky "Add to cart" bar occupies the same
  // bottom-right corner (see .wcm-pdp-sticky-cta in styles.css) — clear it.
  const mobileBottom = isProductDetail ? 140 : 64;

  return (
    <button
      onClick={openWhatsApp}
      type="button"
      aria-label="Chat on WhatsApp"
      title="Chat on WhatsApp"
      style={{
        position: "fixed",
        right: 16,
        bottom: `calc(env(safe-area-inset-bottom, 0px) + ${isMobile ? mobileBottom : 16}px)`,
        zIndex: 70,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        gap: 0,
        minHeight: 52,
        minWidth: 52,
        padding: 0,
        borderRadius: 999,
        border: "none",
        background: "linear-gradient(135deg, #25d366 0%, #128c7e 100%)",
        color: "#fff",
        fontWeight: 800,
        fontSize: 13.5,
        boxShadow: "0 14px 30px rgba(18, 140, 126, 0.28)",
        cursor: "pointer",
        fontFamily: "inherit",
        opacity: isMobile && scrolling ? 0 : 1,
        transform: isMobile && scrolling ? "scale(0.85)" : "scale(1)",
        pointerEvents: isMobile && scrolling ? "none" : "auto",
        transition: "opacity .2s ease, transform .2s ease, bottom .2s ease",
      }}
    >
      <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center" }}>
        <img
          src="/whatsapp_icon.webp"
          alt=""
          style={{ width: 30, height: 30, objectFit: "contain", display: "block" }}
        />
      </span>
    </button>
  );
}

const RECENT_SEARCHES_KEY = "wcm_recent_searches";
const POPULAR_SEARCHES = ["Glucometer", "Wheelchair", "Pulse oximeter", "Nebulizer"];

function highlightText(text: string, query: string) {
  const q = query.trim();
  if (!q) return text;
  const lower = text.toLowerCase();
  const idx = lower.indexOf(q.toLowerCase());
  if (idx === -1) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark style={{ background: "var(--pill-info-bg)", color: "var(--pill-info-fg)", padding: 0 }}>
        {text.slice(idx, idx + q.length)}
      </mark>
      {text.slice(idx + q.length)}
    </>
  );
}

function Header({
  theme,
  toggleTheme,
  cartCount,
  onCartOpen,
  cartOpen,
  authOpen,
  user,
  isAdmin,
  onSignIn,
  onSignOut,
}: {
  theme: string;
  toggleTheme: () => void;
  cartCount: number;
  onCartOpen: () => void;
  cartOpen: boolean;
  authOpen: boolean;
  user: import("./context").WcmUser | null;
  isAdmin: boolean;
  onSignIn: () => void;
  onSignOut: () => Promise<void>;
}) {
  const isMobile = useIsMobile();
  const bundlesOn = useBundlesActive();
  const bundleEndLabel = new Date(BUNDLE_DEALS_END_MS).toLocaleDateString("en-PK", {
    timeZone: "Asia/Karachi",
    month: "short",
    day: "numeric",
  });
  const maxBundleSaving = Math.max(...BUNDLES.map((b) => b.discount));
  const announcementSlides = [
    ...(bundlesOn
      ? [
          {
            icon: "🎁",
            text: isMobile
              ? `Bundle deals · save up to Rs ${maxBundleSaving} · ends ${bundleEndLabel}`
              : `Bundle deals: save up to Rs ${maxBundleSaving} + free delivery · ends ${bundleEndLabel}`,
            chip: "DEAL",
          },
        ]
      : []),
    { icon: "✨", text: "Welcome to Well Care Mart", chip: "NEW" },
    { icon: "🚚", text: "Free delivery in Karachi over Rs 2,500", chip: "KHI" },
    { icon: "🚚", text: "Free delivery nationwide over Rs 5,000", chip: "PK" },
    {
      icon: "📦",
      text: isMobile ? "Delivered in 3–5 working days" : "Orders delivered within 3 to 5 working days",
      chip: "SHIP",
    },
  ];
  const [menuOpen, setMenuOpen] = useState(false);
  // Mobile-only hamburger (Orders lives here now, not in the bottom nav).
  const [navMenuOpen, setNavMenuOpen] = useState(false);
  useEffect(() => { if (cartOpen || authOpen) setMenuOpen(false); }, [cartOpen, authOpen]);
  useEffect(() => { if (cartOpen || authOpen) setNavMenuOpen(false); }, [cartOpen, authOpen]);
  const [search, setSearch] = useState("");
  const [dropOpen, setDropOpen] = useState(false);
  const [recentSearches, setRecentSearches] = useState<string[]>([]);
  const [announcementIndex, setAnnouncementIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const { wishlist, products, cart, productsLoaded, checkoutData, push } = useWcm();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const isProducts = pathname === "/" || pathname.startsWith("/products");
  const isCategories = pathname.startsWith("/categories");
  const isDeals = pathname.startsWith("/deals");
  const isFinder = pathname.startsWith("/finder");
  const isOrders = pathname.startsWith("/orders");

  useEffect(() => {
    try {
      const raw = localStorage.getItem(RECENT_SEARCHES_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) setRecentSearches(parsed.filter((x) => typeof x === "string"));
    } catch {
      // ignore malformed local storage payloads
    }
  }, []);

  const [suggestions, setSuggestions] = useState<Product[]>([]);
  const [suggestTotal, setSuggestTotal] = useState(0);
  const [suggestLoading, setSuggestLoading] = useState(false);
  const [highlightedIdx, setHighlightedIdx] = useState(-1);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setAnnouncementIndex((current) => (current + 1) % announcementSlides.length);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [announcementSlides.length]);

  const fetchSuggestions = useCallback(async (q: string) => {
    if (!q.trim()) { setSuggestions([]); setSuggestTotal(0); return; }
    setSuggestLoading(true);
    const supabase = await getSupabase();
    const { data } = await supabase.rpc("search_products", {
      q,
      cat_filter: "all",
      sort_by: "relevance",
      p_offset: 0,
      p_limit: 6,
    });
    setSuggestLoading(false);
    if (!data) return;
    const rows = data as (Product & { total_count: number })[];
    setSuggestions(rows.map(({ total_count: _t, ...p }) => p as Product));
    setSuggestTotal(rows[0]?.total_count ?? 0);
  }, []);

  useEffect(() => {
    if (search.trim()) setSuggestLoading(true);
    const t = setTimeout(() => fetchSuggestions(search), 220);
    return () => clearTimeout(t);
  }, [search, fetchSuggestions]);

  const persistRecentSearch = (term: string) => {
    const cleaned = term.trim();
    if (!cleaned) return;
    setRecentSearches((prev) => {
      const next = [
        cleaned,
        ...prev.filter((x) => x.toLowerCase() !== cleaned.toLowerCase()),
      ].slice(0, 5);
      localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(next));
      return next;
    });
  };

  const clearSearch = () => {
    setSearch("");
    setDropOpen(false);
  };

  const goSearchPage = (q: string) => {
    const term = q.trim();
    if (term) {
      persistRecentSearch(term);
      trackMetaEvent("Search", { search_string: term });
    }
    clearSearch();
    navigate({ to: "/search", search: { q: term, cat: "all", sort: "relevance", page: 1 } });
  };

  const goProduct = (p: Product) => {
    if (search.trim()) {
      persistRecentSearch(search);
      trackMetaEvent("Search", { search_string: search.trim() });
    }
    clearSearch();
    navigate({
      to: "/products/$productId",
      params: { productId: getProductSeoPathSegment(p, products) },
    });
  };

  const applySearchSuggestion = (term: string) => {
    setSearch(term);
    setDropOpen(true);
    inputRef.current?.focus();
    persistRecentSearch(term);
    trackMetaEvent("Search", { search_string: term.trim() });
  };

  return (
    <>
      <div
        style={{
          background: "var(--grad)",
          color: "#fff",
          fontSize: 12.5,
          padding: "8px 14px",
          letterSpacing: 0.2,
          position: "relative",
          overflow: "hidden",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          flexWrap: "nowrap",
          minHeight: 0,
        }}
      >
        <style>{`@keyframes wcmTopBarSlide{0%{opacity:0;transform:translateY(8px) scale(.985)}8%{opacity:1;transform:translateY(0) scale(1)}88%{opacity:1;transform:translateY(0) scale(1)}100%{opacity:0;transform:translateY(-8px) scale(.99)}}@media(max-width:540px){.wcm-topbar-dots{display:none!important}}`}</style>
        <div
          style={{
            position: "absolute",
            inset: 0,
            background:
              "radial-gradient(220px 56px at 15% 0%, rgba(255,255,255,.22), transparent), radial-gradient(260px 70px at 90% 100%, rgba(255,255,255,.14), transparent)",
            pointerEvents: "none",
          }}
        />
        <div
          key={`announcement-${announcementIndex}`}
          style={{
            display: "flex",
            alignItems: "center",
            flexWrap: "nowrap",
            gap: 10,
            animation: "wcmTopBarSlide 5s ease forwards",
            position: "relative",
            zIndex: 1,
            overflow: "hidden",
            flex: "1 1 0",
            minWidth: 0,
            justifyContent: "center",
          }}
        >
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
              minWidth: 22,
              height: 22,
              borderRadius: 999,
              background: "rgba(255,255,255,.2)",
              border: "1px solid rgba(255,255,255,.45)",
              boxShadow: "inset 0 1px 0 rgba(255,255,255,.25)",
            }}
            aria-hidden="true"
          >
            {announcementSlides[announcementIndex].icon}
          </span>
          <span
            style={{
              overflow: "hidden",
              minWidth: 0,
              flexShrink: 1,
              fontWeight: 700,
              textTransform: "uppercase",
              letterSpacing: isMobile ? 0.3 : 0.55,
              whiteSpace: "nowrap",
              textOverflow: "ellipsis",
            }}
          >
            {announcementSlides[announcementIndex].text}
          </span>
          <span
            style={{
              padding: "2px 7px",
              borderRadius: 999,
              background: "rgba(15,23,42,.28)",
              border: "1px solid rgba(255,255,255,.45)",
              fontSize: 10,
              fontWeight: 800,
              letterSpacing: 0.6,
              lineHeight: 1.2,
              flexShrink: 0,
              whiteSpace: "nowrap",
            }}
          >
            {announcementSlides[announcementIndex].chip}
          </span>
        </div>
        <div
          className="wcm-topbar-dots"
          style={{
            display: "flex",
            gap: 5,
            alignItems: "center",
            marginLeft: 10,
            flexShrink: 0,
            position: "relative",
            zIndex: 1,
          }}
          aria-hidden="true"
        >
          {announcementSlides.map((slide, idx) => (
            <span
              key={slide.chip}
              style={{
                width: idx === announcementIndex ? 18 : 6,
                height: 6,
                borderRadius: 999,
                background: idx === announcementIndex ? "#fff" : "rgba(255,255,255,.45)",
                transition: "all .25s ease",
              }}
            />
          ))}
        </div>
      </div>
      <header
        className="wcm-zoomable"
        style={{
          position: "sticky",
          top: 0,
          zIndex: 50,
          background: "var(--header-bg)",
          backdropFilter: "blur(10px)",
          borderBottom: "1px solid var(--line)",
        }}
      >
        <div
          className="wcm-header-pad wcm-header-grid"
          style={{
            width: "100%",
            maxWidth: 1240,
            margin: "0 auto",
            display: "grid",
            alignItems: "center",
          }}
        >
          <button
            className="wcm-brand-btn"
            onClick={() => navigate({ to: "/" })}
            style={{
              background: "none",
              border: "none",
              padding: 0,
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
            }}
          >
            <img
              src="/logo_updated.webp"
              alt="Wellcare Mart"
              width={76}
              height={38}
              style={{ height: 38, width: "auto", display: "block" }}
            />
          </button>

          <div className="wcm-header-mid">
            <div className="wcm-search-wrap" style={{ position: "relative" }}>
              <span
                style={{
                  position: "absolute",
                  left: 14,
                  top: "50%",
                  transform: "translateY(-50%)",
                  color: "var(--ink-4)",
                  zIndex: 1,
                }}
              >
                {Icons.search}
              </span>
              <input
                ref={inputRef}
                placeholder="Search products…"
                aria-label="Search products"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setDropOpen(true);
                  setHighlightedIdx(-1);
                }}
                onKeyDown={(e) => {
                  if (!dropOpen) return;
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setHighlightedIdx((i) => Math.min(i + 1, suggestions.length));
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setHighlightedIdx((i) => Math.max(i - 1, -1));
                  } else if (e.key === "Escape") {
                    setDropOpen(false);
                    setHighlightedIdx(-1);
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    if (highlightedIdx >= 0 && highlightedIdx < suggestions.length) {
                      goProduct(suggestions[highlightedIdx]);
                    } else {
                      goSearchPage(search);
                    }
                    setHighlightedIdx(-1);
                  }
                }}
                onFocus={() => setDropOpen(true)}
                onBlur={() => setTimeout(() => { setDropOpen(false); setHighlightedIdx(-1); }, 150)}
                style={{
                  width: "100%",
                  padding: "11px 44px 11px 42px",
                  borderRadius:
                    dropOpen && (suggestions.length > 0 || suggestLoading || !search.trim()) ? "18px 18px 0 0" : 99,
                  border: "1px solid var(--line)",
                  background: "var(--bg-elev)",
                  fontSize: 13.5,
                  fontFamily: "inherit",
                  outline: "none",
                  transition: "border-color .15s, box-shadow .15s",
                }}
                onFocusCapture={(e) => {
                  e.currentTarget.style.borderColor = "var(--blue-500)";
                  e.currentTarget.style.background = "var(--card)";
                  e.currentTarget.style.boxShadow = "0 0 0 3px var(--pill-info-bg)";
                }}
                onBlurCapture={(e) => {
                  e.currentTarget.style.borderColor = "var(--line)";
                  e.currentTarget.style.background = "var(--bg-elev)";
                  e.currentTarget.style.boxShadow = "none";
                  e.currentTarget.style.borderRadius = "99px";
                }}
              />
              <VoiceSearchButton
                style={{ position: "absolute", right: 6, top: "50%", transform: "translateY(-50%)", zIndex: 2 }}
                onTranscript={(text) => {
                  setSearch(text);
                  setDropOpen(true);
                }}
                onFinal={(text) => {
                  trackEngagementEvent("VoiceSearch", { label: text, source: "header" });
                  goSearchPage(text);
                }}
                onMessage={(message) => push(message, { tone: "amber" })}
                onStart={() =>
                  trackEngagementEvent("VoiceSearchStart", { label: "Mic tapped", source: "header" })
                }
                onError={(code) =>
                  trackEngagementEvent("VoiceSearchError", { label: code, source: "header" })
                }
              />
              {dropOpen && (suggestions.length > 0 || suggestLoading || !search.trim()) && (
                <div
                  style={{
                    position: "absolute",
                    top: "100%",
                    left: 0,
                    right: 0,
                    maxHeight: "min(68vh, 460px)",
                    background: "var(--card)",
                    border: "1px solid var(--blue-500)",
                    borderTop: "none",
                    borderRadius: "0 0 18px 18px",
                    boxShadow: "0 8px 24px rgba(0,0,0,.12)",
                    zIndex: 200,
                    overflowX: "hidden",
                    overflowY: "auto",
                    WebkitOverflowScrolling: "touch",
                    overscrollBehavior: "contain",
                  }}
                >
                  {!search.trim() ? (
                    <div style={{ padding: 12 }}>
                      {recentSearches.length > 0 && (
                        <div style={{ marginBottom: 12 }}>
                          <div
                            style={{
                              fontSize: 11,
                              fontWeight: 700,
                              color: "var(--ink-4)",
                              marginBottom: 8,
                            }}
                          >
                            Recent searches
                          </div>
                          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                            {recentSearches.map((term) => (
                              <button
                                key={term}
                                onMouseDown={() => applySearchSuggestion(term)}
                                style={{
                                  border: "1px solid var(--line)",
                                  background: "var(--bg-elev)",
                                  borderRadius: 99,
                                  padding: "6px 10px",
                                  fontSize: 12,
                                  color: "var(--ink-3)",
                                  cursor: "pointer",
                                  fontFamily: "inherit",
                                }}
                              >
                                {term}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                      <div>
                        <div
                          style={{
                            fontSize: 11,
                            fontWeight: 700,
                            color: "var(--ink-4)",
                            marginBottom: 8,
                          }}
                        >
                          Popular
                        </div>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                          {POPULAR_SEARCHES.map((term) => (
                            <button
                              key={term}
                              onMouseDown={() => applySearchSuggestion(term)}
                              style={{
                                border: "1px solid var(--line)",
                                background: "var(--card)",
                                borderRadius: 99,
                                padding: "6px 10px",
                                fontSize: 12,
                                color: "var(--ink-2)",
                                cursor: "pointer",
                                fontWeight: 600,
                                fontFamily: "inherit",
                              }}
                            >
                              {term}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  ) : suggestLoading ? (
                    <div style={{ padding: "14px 16px", color: "var(--ink-4)", fontSize: 13 }}>
                      Searching…
                    </div>
                  ) : suggestions.length > 0 ? (
                    <>
                      {suggestions.map((p, idx) => {
                        const badge = getProductBadge(p);
                        return (
                        <button
                          key={p.id}
                          onMouseDown={() => goProduct(p)}
                          onMouseEnter={() => setHighlightedIdx(idx)}
                          onMouseLeave={() => setHighlightedIdx(-1)}
                          style={{
                            width: "100%",
                            display: "flex",
                            alignItems: "center",
                            gap: 12,
                            padding: "10px 16px",
                            background: highlightedIdx === idx ? "var(--chip-2)" : "none",
                            border: "none",
                            cursor: "pointer",
                            textAlign: "left",
                            borderBottom: "1px solid var(--line)",
                          }}
                        >
                          <div
                            style={{
                              width: 38, height: 38, borderRadius: 9, overflow: "hidden",
                              border: "1px solid var(--line)", background: "var(--bg-elev)",
                              flexShrink: 0, display: "inline-flex", alignItems: "center", justifyContent: "center",
                            }}
                          >
                            {p.image_url ? (
                              <img src={p.image_url} alt={p.name} loading="lazy" decoding="async"
                                style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                            ) : (
                              <ProductImageFallback cat={p.cat} name={p.name} brand={p.brand} swatch={p.swatch} compact />
                            )}
                          </div>
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div
                              style={{
                                fontSize: 13.5, fontWeight: 600, color: "var(--ink)", lineHeight: 1.3,
                                display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical",
                                overflow: "hidden", wordBreak: "break-word",
                              }}
                            >
                              {highlightText(p.name, search)}
                            </div>
                            {badge && (
                              <span style={{ display: "inline-block", marginTop: 3 }}>
                                <Pill tone={badge.tone}>{badge.label}</Pill>
                              </span>
                            )}
                          </div>
                          <div style={{ marginLeft: "auto", fontSize: 13, fontWeight: 700, color: "var(--blue-600)", flexShrink: 0 }}>
                            Rs {p.price.toLocaleString()}
                          </div>
                        </button>
                        );
                      })}
                      {/* See all results row */}
                      <button
                        onMouseDown={() => goSearchPage(search)}
                        onMouseEnter={() => setHighlightedIdx(suggestions.length)}
                        onMouseLeave={() => setHighlightedIdx(-1)}
                        style={{
                          width: "100%",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          padding: "11px 16px",
                          background: highlightedIdx === suggestions.length ? "var(--chip-2)" : "var(--bg-elev)",
                          border: "none",
                          cursor: "pointer",
                          fontFamily: "inherit",
                        }}
                      >
                        <span style={{ fontSize: 13, fontWeight: 700, color: "var(--blue-600)" }}>
                          See all {suggestTotal > 0 ? `${suggestTotal.toLocaleString()} ` : ""}results for "{search}"
                        </span>
                        <span style={{ fontSize: 13, color: "var(--blue-500)" }}>→</span>
                      </button>
                    </>
                  ) : (
                    <div style={{ padding: "12px 14px" }}>
                      <div style={{ color: "var(--ink-3)", fontSize: 13, fontWeight: 700 }}>
                        No matching products found
                      </div>
                      <div style={{ color: "var(--ink-4)", fontSize: 12, marginTop: 4 }}>
                        Try one of these popular searches:
                      </div>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 7, marginTop: 9 }}>
                        {POPULAR_SEARCHES.slice(0, 3).map((term) => (
                          <button
                            key={`empty-${term}`}
                            onMouseDown={() => applySearchSuggestion(term)}
                            style={{
                              border: "1px solid var(--line)", background: "var(--bg-elev)",
                              borderRadius: 99, padding: "6px 9px", fontSize: 12, fontWeight: 700,
                              color: "var(--ink-3)", cursor: "pointer", fontFamily: "inherit",
                            }}
                          >
                            {term}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            <nav className="wcm-nav-desktop" style={{ display: "flex", gap: 4 }}>
              <NavBtn active={isProducts} onClick={() => navigate({ to: "/" })} icon={Icons.home}>
                Shop
              </NavBtn>
              <NavBtn
                active={isCategories}
                onClick={() => navigate({ to: "/categories" })}
                icon={Icons.filter}
              >
                Categories
              </NavBtn>
              <NavBtn
                active={isFinder}
                onClick={() => navigate({ to: "/finder", search: { need: undefined, from: "header" } })}
                icon={Icons.sparkle}
              >
                Find product
              </NavBtn>
              {bundlesOn && (
                <NavBtn
                  active={isDeals}
                  onClick={() => navigate({ to: "/deals" })}
                  icon={Icons.percent}
                >
                  Deals
                </NavBtn>
              )}
              <NavBtn
                active={isOrders}
                onClick={() => navigate({ to: "/orders" })}
                icon={Icons.pkg}
              >
                Orders
              </NavBtn>
            </nav>
          </div>

          <div className="wcm-header-right">
            {isAdmin && <ThemeToggle theme={theme} onToggle={toggleTheme} />}
            <button
              className="wcm-mobile-only wcm-menu-btn"
              onClick={() => setNavMenuOpen(true)}
              aria-label="Open menu"
              aria-expanded={navMenuOpen}
              style={iconBtn}
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              >
                <path d="M4 7h16M4 12h16M4 17h16" />
              </svg>
            </button>
            <button
              onClick={() => {
                const phone = import.meta.env.WHATSAPP_NUMBER || "923442345500";
                const checkoutSnapshot = pathname.startsWith("/checkout")
                  ? resolveCheckoutSnapshot(checkoutData, cart, products, productsLoaded)
                  : null;
                const message = checkoutSnapshot
                  ? buildCartWhatsappMessage(checkoutSnapshot)
                  : buildWhatsappInquiryMessage(
                      getCurrentProductFromPath(pathname, products),
                      products,
                    );
                const url = `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
                trackMetaEvent("Contact");
                window.open(url, "_blank");
              }}
              title="Contact via WhatsApp"
              aria-label="Contact via WhatsApp"
              className="wcm-desktop-only"
              style={{
                ...iconBtn,
                color: "#25D366",
                borderColor: "rgba(37, 211, 102, .25)",
                background: "rgba(37, 211, 102, .08)",
                marginRight: 8,
                transition: "transform .15s, box-shadow .15s",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.transform = "scale(1.05)";
                e.currentTarget.style.boxShadow = "0 0 0 4px rgba(37,211,102,.08)";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.transform = "scale(1)";
                e.currentTarget.style.boxShadow = "none";
              }}
            >
              <img
                src="/whatsapp_icon.webp"
                alt=""
                style={{ width: 18, height: 18, objectFit: "contain", display: "block" }}
              />
            </button>
            <span className="wcm-desktop-only" style={{ display: "inline-flex" }}>
              <TextSizeButton style={iconBtn} />
            </span>
            <button
              onClick={onCartOpen}
              aria-label="Cart"
              data-cart-target=""
              className="wcm-desktop-only"
              style={{ ...iconBtn, position: "relative" }}
            >
              {Icons.cart}
              {cartCount > 0 && <CartBadge n={cartCount} />}
            </button>
            {user ? (
              <div className="wcm-desktop-only" style={{ position: "relative" }}>
                <button
                  onClick={() => setMenuOpen((o: boolean) => !o)}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "4px 10px 4px 4px",
                    borderRadius: 99,
                    border: "1px solid var(--line)",
                    background: "var(--card)",
                    cursor: "pointer",
                    fontFamily: "inherit",
                  }}
                >
                  <div
                    style={{
                      width: 30,
                      height: 30,
                      borderRadius: 99,
                      background: "var(--grad)",
                      color: "#fff",
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontSize: 11,
                      fontWeight: 800,
                    }}
                  >
                    {user.initials}
                  </div>
                  <span
                    className="wcm-user-name"
                    style={{ fontSize: 13, fontWeight: 700, color: "var(--ink-2)" }}
                  >
                    {user.firstName}
                  </span>
                </button>
                {menuOpen && (
                  <>
                    <div
                      onClick={() => setMenuOpen(false)}
                      style={{ position: "fixed", inset: 0, zIndex: 60 }}
                    />
                    <div
                      style={{
                        position: "absolute",
                        right: 0,
                        top: "calc(100% + 8px)",
                        zIndex: 61,
                        minWidth: 240,
                        background: "var(--card)",
                        border: "1px solid var(--line)",
                        borderRadius: 14,
                        boxShadow: "var(--shadow-lg)",
                        overflow: "hidden",
                      }}
                    >
                      <div style={{ padding: "14px 16px", borderBottom: "1px solid var(--line)" }}>
                        <div style={{ fontSize: 14, fontWeight: 800, color: "var(--ink)" }}>
                          {user.firstName} {user.lastName}
                        </div>
                        <div style={{ fontSize: 12, color: "var(--ink-4)", marginTop: 2 }}>
                          {user.email}
                        </div>
                      </div>
                      <button
                        onClick={() => {
                          setMenuOpen(false);
                          navigate({ to: "/orders" });
                        }}
                        style={menuItem}
                      >
                        {Icons.pkg} My orders
                      </button>
                      <button
                        onClick={() => {
                          setMenuOpen(false);
                          navigate({ to: "/account" });
                        }}
                        style={menuItem}
                      >
                        {Icons.user} Account settings
                      </button>
                      <button
                        onClick={() => {
                          setMenuOpen(false);
                          navigate({ to: "/wishlist" });
                        }}
                        style={menuItem}
                      >
                        {Icons.heart} Saved items
                        {wishlist.length > 0 && (
                          <span
                            style={{
                              marginLeft: "auto",
                              minWidth: 18,
                              height: 18,
                              borderRadius: 99,
                              background: "var(--ink)",
                              color: "var(--card)",
                              fontSize: 10,
                              fontWeight: 800,
                              display: "inline-flex",
                              alignItems: "center",
                              justifyContent: "center",
                              padding: "0 5px",
                            }}
                          >
                            {wishlist.length}
                          </span>
                        )}
                      </button>
                      <div style={{ height: 1, background: "var(--line)" }} />
                      <button
                        onClick={() => {
                          setMenuOpen(false);
                          onSignOut();
                        }}
                        style={{ ...menuItem, color: "var(--pill-rose-fg)" }}
                      >
                        <svg
                          width="16"
                          height="16"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.8"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
                        </svg>
                        Sign out
                      </button>
                    </div>
                  </>
                )}
              </div>
            ) : (
              <button
                onClick={onSignIn}
                aria-label="Sign in"
                className="wcm-desktop-only"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  padding: "8px 14px",
                  borderRadius: 99,
                  background: "var(--grad)",
                  color: "#fff",
                  border: "none",
                  cursor: "pointer",
                  fontWeight: 700,
                  fontSize: 13,
                  fontFamily: "inherit",
                  whiteSpace: "nowrap",
                  boxShadow: "0 6px 14px -6px rgba(37,99,235,.4)",
                }}
              >
                {Icons.user} <span className="wcm-user-name">Sign in</span>
              </button>
            )}
          </div>
        </div>
      </header>
      {navMenuOpen && (
        <>
          <style>{`
            @keyframes wcmMenuFade{from{opacity:0}to{opacity:1}}
            @keyframes wcmMenuSlideRight{from{transform:translateX(100%)}to{transform:translateX(0)}}
          `}</style>
          <div
            onClick={() => setNavMenuOpen(false)}
            style={{
              position: "fixed",
              inset: 0,
              background: "var(--overlay)",
              zIndex: 110,
              animation: "wcmMenuFade .2s ease",
            }}
          />
          <aside
            aria-label="Menu"
            style={{
              position: "fixed",
              top: 0,
              right: 0,
              bottom: 0,
              width: "min(300px, 84vw)",
              background: "var(--card)",
              zIndex: 111,
              display: "flex",
              flexDirection: "column",
              boxShadow: "-20px 0 60px -20px rgba(0,0,0,.3)",
              animation: "wcmMenuSlideRight .25s ease",
              overflowY: "auto",
              paddingBottom: "env(safe-area-inset-bottom, 0px)",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                padding: "16px 16px 14px",
                borderBottom: "1px solid var(--line)",
              }}
            >
              {user ? (
                <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                  <div
                    style={{
                      width: 38,
                      height: 38,
                      flexShrink: 0,
                      borderRadius: 99,
                      background: "var(--grad)",
                      color: "#fff",
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontSize: 13,
                      fontWeight: 800,
                    }}
                  >
                    {user.initials}
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 800, color: "var(--ink)" }}>
                      {user.firstName} {user.lastName}
                    </div>
                    <div
                      style={{
                        fontSize: 12,
                        color: "var(--ink-4)",
                        marginTop: 2,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {user.email}
                    </div>
                  </div>
                </div>
              ) : (
                <button
                  onClick={() => {
                    setNavMenuOpen(false);
                    onSignIn();
                  }}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "10px 18px",
                    borderRadius: 99,
                    background: "var(--grad)",
                    color: "#fff",
                    border: "none",
                    cursor: "pointer",
                    fontWeight: 700,
                    fontSize: 14,
                    fontFamily: "inherit",
                    boxShadow: "0 6px 14px -6px rgba(37,99,235,.4)",
                  }}
                >
                  {Icons.user} Sign in
                </button>
              )}
              <button
                onClick={() => setNavMenuOpen(false)}
                aria-label="Close menu"
                style={{ ...iconBtn, width: 34, height: 34 }}
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                >
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </div>
            <button
              onClick={() => {
                setNavMenuOpen(false);
                navigate({ to: "/orders" });
              }}
              style={menuItem}
            >
              {Icons.pkg} My orders
            </button>
            <button
              onClick={() => {
                setNavMenuOpen(false);
                navigate({ to: "/track-order" });
              }}
              style={menuItem}
            >
              {Icons.truck} Track an order
            </button>
            <TextSizeRow />
            {user && (
              <>
                <button
                  onClick={() => {
                    setNavMenuOpen(false);
                    navigate({ to: "/wishlist" });
                  }}
                  style={menuItem}
                >
                  {Icons.heart} Saved items
                  {wishlist.length > 0 && (
                    <span
                      style={{
                        marginLeft: "auto",
                        minWidth: 18,
                        height: 18,
                        borderRadius: 99,
                        background: "var(--ink)",
                        color: "var(--card)",
                        fontSize: 10,
                        fontWeight: 800,
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        padding: "0 5px",
                      }}
                    >
                      {wishlist.length}
                    </span>
                  )}
                </button>
                <button
                  onClick={() => {
                    setNavMenuOpen(false);
                    navigate({ to: "/account" });
                  }}
                  style={menuItem}
                >
                  {Icons.user} Account settings
                </button>
                <div style={{ height: 1, background: "var(--line)", margin: "4px 0" }} />
                <button
                  onClick={() => {
                    setNavMenuOpen(false);
                    onSignOut();
                  }}
                  style={{ ...menuItem, color: "var(--pill-rose-fg)" }}
                >
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
                  </svg>
                  Sign out
                </button>
              </>
            )}
          </aside>
        </>
      )}
    </>
  );
}

const CartBadge = ({ n }: { n: number }) => (
  <span
    style={{
      position: "absolute",
      top: -4,
      right: -4,
      minWidth: 18,
      height: 18,
      padding: "0 5px",
      borderRadius: 99,
      background: "var(--green-500)",
      color: "#fff",
      fontSize: 10.5,
      fontWeight: 800,
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      border: "2px solid var(--card)",
    }}
  >
    {n}
  </span>
);

const menuItem: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  width: "100%",
  padding: "11px 16px",
  border: "none",
  background: "transparent",
  color: "var(--ink-2)",
  fontSize: 13.5,
  fontWeight: 600,
  cursor: "pointer",
  textAlign: "left",
  fontFamily: "inherit",
};

function NavBtn({
  active,
  onClick,
  children,
  icon,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
  icon: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 7,
        padding: "9px 14px",
        borderRadius: 99,
        background: active ? "var(--ink)" : "transparent",
        color: active ? "var(--card)" : "var(--ink-2)",
        border: "none",
        cursor: "pointer",
        fontWeight: 700,
        fontSize: 13.5,
        fontFamily: "inherit",
      }}
    >
      <span style={{ display: "inline-flex" }}>{icon}</span> {children}
    </button>
  );
}

function BottomNav({
  cartCount,
  cartOpen,
  onCartOpen,
  onCartClose,
}: {
  cartCount: number;
  cartOpen: boolean;
  onCartOpen: () => void;
  onCartClose: () => void;
}) {
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const isCartActive = !!cartOpen;
  const isProducts = !isCartActive && (pathname === "/" || pathname.startsWith("/products"));
  const isCategories = !isCartActive && pathname.startsWith("/categories");
  const bundlesOn = useBundlesActive();
  const isDeals = !isCartActive && pathname.startsWith("/deals");

  const items = [
    {
      id: "products",
      label: "Shop",
      icon: Icons.home,
      action: () => {
        onCartClose?.();
        navigate({ to: "/" });
      },
      active: isProducts,
    },
    {
      id: "categories",
      label: "Categories",
      icon: Icons.filter,
      action: () => {
        onCartClose?.();
        navigate({ to: "/categories" });
      },
      active: isCategories,
    },
    {
      id: "finder",
      label: "Find",
      icon: Icons.sparkle,
      action: () => {
        onCartClose?.();
        navigate({ to: "/finder", search: { need: undefined, from: "bottom bar" } });
      },
      active: !isCartActive && pathname.startsWith("/finder"),
    },
    ...(bundlesOn
      ? [
          {
            id: "deals",
            label: "Deals",
            icon: Icons.percent,
            action: () => {
              onCartClose?.();
              navigate({ to: "/deals" });
            },
            active: isDeals,
            dot: true,
          },
        ]
      : []),
    {
      id: "cart",
      label: "Cart",
      icon: Icons.cart,
      action: onCartOpen,
      badge: cartCount,
      active: isCartActive,
    },
  ];
  return (
    <nav className="wcm-bottomnav">
      {items.map((it) => (
        <button
          key={it.id}
          data-cart-target={it.id === "cart" ? "" : undefined}
          onClick={it.action}
          style={{
            position: "relative",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: 2,
            padding: "6px 8px",
            border: "none",
            background: "transparent",
            color: it.active
              ? "var(--blue-700)"
              : "dot" in it && it.dot
                ? "var(--pill-rose-fg)"
                : "var(--ink-3)",
            fontWeight: 700,
            fontSize: 11,
            cursor: "pointer",
            fontFamily: "inherit",
            minWidth: 56,
          }}
        >
          <span style={{ position: "relative" }}>
            {it.icon}
            {(it.badge ?? 0) > 0 && <CartBadge n={it.badge as number} />}
            {"dot" in it && it.dot && !it.active && (
              <span
                aria-hidden="true"
                className="wcm-deals-badge"
                style={{
                  position: "absolute",
                  top: -7,
                  right: -20,
                  padding: "1px 5px",
                  borderRadius: 999,
                  background: "var(--pill-rose-fg)",
                  color: "#fff",
                  fontSize: 8.5,
                  fontWeight: 800,
                  letterSpacing: 0.3,
                  lineHeight: 1.3,
                }}
              >
                SAVE
              </span>
            )}
          </span>
          {it.label}
        </button>
      ))}
    </nav>
  );
}

function ThemeToggle({ theme, onToggle }: { theme: string; onToggle: () => void }) {
  const dark = theme === "dark";
  return (
    <button
      onClick={onToggle}
      aria-label={`Switch to ${dark ? "light" : "dark"} mode`}
      title={`Switch to ${dark ? "light" : "dark"} mode`}
      style={{
        position: "relative",
        width: 54,
        height: 30,
        borderRadius: 99,
        border: "1px solid var(--line)",
        background: dark
          ? "linear-gradient(135deg, #050505, #1a1a1a)"
          : "linear-gradient(135deg, #f0f9ff, #fef9c3)",
        cursor: "pointer",
        padding: 0,
        transition: "background .25s ease",
        boxShadow: "inset 0 1px 2px rgba(0,0,0,.1)",
        flexShrink: 0,
      }}
    >
      <span
        style={{
          position: "absolute",
          left: 8,
          top: "50%",
          transform: "translateY(-50%)",
          color: dark ? "rgba(255,255,255,.35)" : "#f59e0b",
          display: "inline-flex",
        }}
      >
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
        </svg>
      </span>
      <span
        style={{
          position: "absolute",
          right: 8,
          top: "50%",
          transform: "translateY(-50%)",
          color: dark ? "#cbd5e1" : "rgba(15,23,42,.25)",
          display: "inline-flex",
        }}
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
          <path d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79Z" />
        </svg>
      </span>
      <span
        style={{
          position: "absolute",
          top: 3,
          left: dark ? 27 : 3,
          width: 22,
          height: 22,
          borderRadius: 99,
          background: dark ? "linear-gradient(135deg, #262626, #404040)" : "#fff",
          boxShadow: "0 2px 6px rgba(0,0,0,.25), 0 1px 2px rgba(0,0,0,.15)",
          transition: "left .25s cubic-bezier(.4,.7,.3,1.3), background .25s",
        }}
      />
    </button>
  );
}

const iconBtn: React.CSSProperties = {
  width: 38,
  height: 38,
  borderRadius: 99,
  border: "1px solid var(--line)",
  background: "var(--card)",
  color: "var(--ink-2)",
  cursor: "pointer",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  flexShrink: 0,
};

function Footer() {
  return (
    <footer
      className="wcm-zoomable"
      style={{ background: "var(--card)", borderTop: "1px solid var(--line)", marginTop: "auto" }}
    >
      <div
        className="wcm-footer-cols"
        style={{
          width: "100%",
          maxWidth: 1240,
          margin: "0 auto",
          padding: "30px 24px 24px",
          display: "grid",
        }}
      >
        <div>
          <WellcareWordmark height={22} />
          <p
            style={{
              marginTop: 14,
              color: "var(--ink-4)",
              fontSize: 13,
              lineHeight: 1.6,
              maxWidth: 340,
            }}
          >
            Wellcare Mart is your trusted online destination for reliable home healthcare — from
            daily monitoring to mobility, delivered to your door.
          </p>
        </div>
        {[
          {
            h: "Shop",
            links: [
              { label: "Glucometers", href: "/categories/glucometers" },
              { label: "BP Monitors", href: "/categories/bp-digital" },
              { label: "Wheel Chairs", href: "/categories/wheelchairs" },
              { label: "Nebulizers", href: "/categories/nebulizer" },
              { label: "Hearing Aids", href: "/categories/hearing-aids" },
              { label: "Massagers", href: "/categories/massagers" },
            ],
          },
          {
            h: "Help",
            links: [
              { label: "Track an order", href: "/orders" },
              { label: "Returns & refunds", href: "/policies#returns" },
              { label: "Shipping", href: "/policies#shipping" },
              { label: "Contact us", href: "/policies#contact" },
              { label: "FAQs", href: "/faqs" },
            ],
          },
          {
            h: "Company",
            links: [
              { label: "About Wellcare", href: "/about" },
              { label: "Privacy", href: "/policies#privacy" },
              { label: "Terms", href: "/policies#terms" },
            ],
          },
        ].map((col) => (
          <div key={col.h}>
            <div
              style={{
                fontSize: 12,
                fontWeight: 800,
                letterSpacing: 0.4,
                color: "var(--ink-3)",
                textTransform: "uppercase",
                marginBottom: 10,
              }}
            >
              {col.h}
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
              {col.links.map((l) => (
                <a
                  key={l.label}
                  href={l.href}
                  style={{
                    color: "var(--ink-2)",
                    textDecoration: "none",
                    fontSize: 13.5,
                    fontWeight: 600,
                    padding: "10px 0",
                    display: "block",
                  }}
                >
                  {l.label}
                </a>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div
        style={{
          borderTop: "1px solid var(--line-2)",
          padding: "14px 24px",
          textAlign: "center",
          color: "var(--ink-4)",
          fontSize: 12,
        }}
      >
        © 2026 Wellcare Mart · Your Health, Our Care
      </div>
    </footer>
  );
}
