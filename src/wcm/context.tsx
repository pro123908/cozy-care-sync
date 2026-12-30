import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { getSupabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";
import { useToasts } from "./ui";
import { CART_ADD_EVENT, CART_FLY_MS, type CartAddDetail } from "./cart-fly";
import type { WcmUser } from "./auth";
import {
  CATEGORIES,
  PRODUCTS,
  type Category,
  type Product,
  type Order,
  type OrderReview,
  getUnitPrice,
  isOutOfStockBlocked,
  normalizeSizeOptions,
  normalizeVariantOptions,
} from "./data";
import { trackMetaEvent, toMetaValue } from "@/lib/meta-pixel";

type ProductRecord = Database["public"]["Tables"]["products"]["Row"] & {
  categories?: { name?: string | null } | null;
  sales_count?: number | null;
  variant_options?: unknown;
};

const MAX_QTY_PER_PRODUCT = 5;

type CategoryRecord = Database["public"]["Tables"]["categories"]["Row"];

function scheduleIdleTask(task: () => void) {
  const idleWindow = window as Window & {
    requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
    cancelIdleCallback?: (handle: number) => void;
  };

  if (typeof idleWindow.requestIdleCallback === "function") {
    const handle = idleWindow.requestIdleCallback(task, { timeout: 1500 });
    return () => idleWindow.cancelIdleCallback?.(handle);
  }

  const handle = window.setTimeout(task, 200);
  return () => window.clearTimeout(handle);
}

export type CartLine = { id: string; qty: number; size?: string };
export type CheckoutState = { items: any[]; subtotal: number; shipping: number; total: number };

// Re-export for consumers
export type { WcmUser };

type WcmContextType = {
  // Theme
  theme: string;
  toggleTheme: () => void;
  // User & Auth
  user: WcmUser | null;
  isAdmin: boolean;
  authReady: boolean;
  setUser: (u: WcmUser | null) => void;
  authOpen: boolean;
  setAuthOpen: (v: boolean) => void;
  onSignOut: () => Promise<void>;
  // Cart
  cart: CartLine[];
  setCart: Dispatch<SetStateAction<CartLine[]>>;
  cartOpen: boolean;
  setCartOpen: (v: boolean) => void;
  cartCount: number;
  addToCart: (p: Product, qty?: number, size?: string) => void;
  removeFromCart: (p: Product, qty: number, size?: string) => void;
  // Wishlist
  wishlist: string[];
  toggleWishlist: (id: string) => void;
  // Products
  products: Product[];
  productsLoaded: boolean;
  categories: Category[];
  categoriesLoaded: boolean;
  // Orders
  orders: Order[];
  setOrders: Dispatch<SetStateAction<Order[]>>;
  ordersLoaded: boolean;
  loadOrders: (userId: string, email?: string) => Promise<void>;
  submitOrderReview: (
    orderId: string,
    productId: string,
    rating: number,
    comment: string,
  ) => Promise<void>;
  // Checkout
  checkoutData: CheckoutState | null;
  setCheckoutData: Dispatch<SetStateAction<CheckoutState | null>>;
  successOrder: Order | null;
  setSuccessOrder: Dispatch<SetStateAction<Order | null>>;
  // Toasts
  push: (msg: string, opts?: { tone?: string; icon?: React.ReactNode; ms?: number }) => void;
  Toaster: React.ComponentType;
};

const WcmContext = createContext<WcmContextType | null>(null);

export function useWcm() {
  const ctx = useContext(WcmContext);
  if (!ctx) throw new Error("useWcm must be used within WcmProvider");
  return ctx;
}

export function useProductRatings() {
  const { orders } = useWcm();

  return useCallback(
    (productId: string) => {
      const ratings: number[] = [];

      for (const order of orders) {
        const review = order.product_reviews?.[productId];
        if (review?.rating) {
          ratings.push(review.rating);
        }
      }

      if (ratings.length === 0) {
        return { average: 0, count: 0 };
      }

      const sum = ratings.reduce((a, b) => a + b, 0);
      const average = Math.round((sum / ratings.length) * 2) / 2; // Round to .5

      return { average, count: ratings.length };
    },
    [orders],
  );
}

export type PublicProductReview = {
  id: string;
  rating: number;
  comment: string | null;
  created_at: string;
};

// Public, cross-customer reviews for a single product — distinct from
// useProductRatings above, which only ever reflects the signed-in user's
// *own* past reviews (order_reviews RLS previously only granted SELECT to a
// review's author or an admin). Requires the "Anyone can read approved
// reviews" policy (status = 'approved') added alongside this hook.
export function usePublicProductReviews(productId: string | undefined) {
  const [reviews, setReviews] = useState<PublicProductReview[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!productId) {
      setReviews([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    (async () => {
      const supabase = await getSupabase();
      const { data, error } = await supabase
        .from("order_reviews")
        // status isn't in the generated Database type yet (codegen predates
        // the moderation migration) — select it by name anyway, the column
        // exists in production.
        .select("id, rating, comment, created_at, status")
        .eq("product_id", productId)
        .eq("status", "approved")
        .order("created_at", { ascending: false });
      if (cancelled) return;
      setLoading(false);
      if (error || !data) {
        setReviews([]);
        return;
      }
      setReviews(
        (data as unknown as PublicProductReview[]).map((r) => ({
          id: r.id,
          rating: r.rating,
          comment: r.comment,
          created_at: r.created_at,
        })),
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [productId]);

  const count = reviews.length;
  const average =
    count === 0 ? 0 : Math.round((reviews.reduce((sum, r) => sum + r.rating, 0) / count) * 2) / 2;

  return { reviews, loading, average, count };
}

export type Testimonial = {
  id: string;
  source: string;
  reviewer_name: string;
  product_id: string;
  rating: number | null;
  review_text: string | null;
  screenshot_url: string | null;
  source_url: string | null;
  review_date: string | null;
  display_order: number | null;
  created_at: string;
};

// Manually-curated Facebook/Daraz reviews (product_reviews table, entered by
// hand from screenshots in the admin app's /product-reviews page) — a
// deliberately separate, independent source from usePublicProductReviews
// above (real, order-linked reviews). Kept unmerged on purpose: the two
// have different rating semantics (a Facebook review is often a thumbs-up
// with no star rating at all) and mixing them would change the "real"
// average rating math site-wide. Do not combine these two hooks without
// re-checking that decision.
//
// Shown as a site-wide "Testimonials" timeline (every published row, on
// every product page) rather than filtered to the product being viewed —
// product_id is kept for a small "on: <product>" attribution tag, not as a
// display filter. Fetched once and cached module-scope (same shape as
// lib/hooks/useProducts.ts in the admin app) since the exact same list
// renders on every PDP — without this, navigating from product to product
// would needlessly refetch identical data every time.
const TESTIMONIALS_CACHE_TTL_MS = 60_000;
let testimonialsCache: { data: Testimonial[]; fetchedAt: number } | null = null;
let testimonialsInFlight: Promise<Testimonial[]> | null = null;

async function fetchTestimonials(): Promise<Testimonial[]> {
  if (testimonialsInFlight) return testimonialsInFlight;
  testimonialsInFlight = (async () => {
    const supabase = await getSupabase();
    const { data, error } = await supabase
      .from("product_reviews")
      .select(
        "id, source, reviewer_name, product_id, rating, review_text, screenshot_url, source_url, review_date, display_order, created_at",
      )
      .eq("is_published", true);
    testimonialsInFlight = null;
    if (error || !data) return testimonialsCache?.data ?? [];
    const result = data as unknown as Testimonial[];
    testimonialsCache = { data: result, fetchedAt: Date.now() };
    return result;
  })();
  return testimonialsInFlight;
}

export function useTestimonials() {
  const [testimonials, setTestimonials] = useState<Testimonial[]>(() => testimonialsCache?.data ?? []);
  const [loading, setLoading] = useState(() => !testimonialsCache);

  useEffect(() => {
    if (testimonialsCache && Date.now() - testimonialsCache.fetchedAt < TESTIMONIALS_CACHE_TTL_MS) return;
    let cancelled = false;
    fetchTestimonials().then((data) => {
      if (!cancelled) {
        setTestimonials(data);
        setLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return { testimonials, loading };
}

export function WcmProvider({ children }: { children: React.ReactNode }) {
  const [theme, setTheme] = useState<string>("light");
  useEffect(() => {
    try {
      const stored = localStorage.getItem("wcm-theme");
      if (stored && stored !== "light") setTheme(stored);
    } catch {}
  }, []);
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try {
      localStorage.setItem("wcm-theme", theme);
    } catch {}
  }, [theme]);
  const toggleTheme = () => setTheme((t) => (t === "dark" ? "light" : "dark"));

  const [user, setUser] = useState<WcmUser | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [cart, setCart] = useState<CartLine[]>(() => {
    try {
      const saved = localStorage.getItem("wcm-cart");
      return saved ? (JSON.parse(saved) as CartLine[]) : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("wcm-cart", JSON.stringify(cart));
    } catch {}
  }, [cart]);

  const [wishlist, setWishlist] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem("wcm-wishlist");
      return saved ? (JSON.parse(saved) as string[]) : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("wcm-wishlist", JSON.stringify(wishlist));
    } catch {}
  }, [wishlist]);

  const toggleWishlist = (id: string) => {
    const isCurrentlySaved = wishlist.includes(id);
    if (!isCurrentlySaved) {
      const product = products.find((p) => p.id === id);
      const productUnitPrice = product ? getUnitPrice(product) : 0;
      trackMetaEvent(
        "AddToWishlist",
        {
          content_ids: [id],
          content_name: product?.name || id,
          content_type: "product",
          content_category: product?.category_name || product?.cat,
          brand: product?.brand,
          num_items: 1,
          contents: [{ id, quantity: 1, item_price: toMetaValue(productUnitPrice) }],
          value: toMetaValue(productUnitPrice),
          currency: "PKR",
        },
        {
          userData: { email: user?.email },
        },
      );
    }

    setWishlist((w) => {
      const isAdding = !w.includes(id);
      return isAdding ? [...w, id] : w.filter((x) => x !== id);
    });
    push(isCurrentlySaved ? "Removed from saved items" : "Added to saved items");
  };
  const [ordersLoaded, setOrdersLoaded] = useState(false);
  const [orders, setOrders] = useState<Order[]>([]);
  const [checkoutData, setCheckoutData] = useState<CheckoutState | null>(null);
  const [successOrder, setSuccessOrder] = useState<Order | null>(null);
  const [products, setProducts] = useState<Product[]>(PRODUCTS);
  const [productsLoaded, setProductsLoaded] = useState(false);
  const [categories, setCategories] = useState<Category[]>(CATEGORIES);
  const [categoriesLoaded, setCategoriesLoaded] = useState(false);
  const { push, Toaster } = useToasts();

  const loadOrders = useCallback(async (userId: string, email?: string) => {
    const supabase = await getSupabase();
    const [ordersRes, guestOrdersRes, reviewsRes] = await Promise.all([
      supabase
        .from("orders")
        .select("*")
        .eq("user_id", userId)
        .order("created_at", { ascending: false }),
      email
        ? supabase
            .from("orders")
            .select("*")
            .eq("email", email)
            .is("user_id", null)
            .order("created_at", { ascending: false })
        : Promise.resolve({ data: null, error: null }),
      supabase
        .from("order_reviews")
        .select("order_code, product_id, rating, comment")
        .eq("user_id", userId),
    ]);
    setOrdersLoaded(true);
    if (ordersRes.error || !ordersRes.data) return;

    const mergedOrders = [...ordersRes.data];
    if (!guestOrdersRes.error && guestOrdersRes.data) {
      const existingCodes = new Set(mergedOrders.map((order) => order.order_code));
      for (const guestOrder of guestOrdersRes.data) {
        if (!existingCodes.has(guestOrder.order_code)) {
          mergedOrders.push(guestOrder);
        }
      }
      mergedOrders.sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
      );
    }

    let reviewsData = reviewsRes.data || [];
    if (reviewsRes.error) {
      // Backward compatibility if product_id is not present yet.
      const fallbackReviewsRes = await supabase
        .from("order_reviews")
        .select("order_code, rating, comment")
        .eq("user_id", userId);

      reviewsData = (fallbackReviewsRes.data || []).map(
        (row: { order_code: string; rating: number; comment: string | null }) => ({
          ...row,
          product_id: "__order__",
        }),
      );
    }

    const reviewMap: Record<string, Record<string, OrderReview>> = {};
    for (const r of reviewsData) {
      if (!r.product_id || r.product_id === "__order__") continue;
      if (!reviewMap[r.order_code]) {
        reviewMap[r.order_code] = {};
      }
      reviewMap[r.order_code][r.product_id] = { rating: r.rating, comment: r.comment || "" };
    }

    // RLS scopes this to the customer's own orders (courier_bookings "Customers
    // can read their own courier bookings" policy) — safe to request every
    // order code here, ownership is enforced server-side either way.
    type CourierInfo = {
      trackingNumber: string;
      status: string;
      statusHistory: Array<{ status: string; statusWithCity: string; at: string; message?: string }> | null;
      provider: string;
    };
    const courierMap: Record<string, CourierInfo> = {};
    type LogikeaBookingRow = { order_id: string; consignment_no: string; status: string; status_history: unknown; synced_at: string | null };
    if (mergedOrders.length > 0) {
      const orderCodes = mergedOrders.map((o) => o.order_code);
      const [{ data: courierRows }, { data: logikeaRows }] = await Promise.all([
        supabase
          .from("courier_bookings")
          .select("order_id, tracking_number, status, status_history, synced_at, courier")
          .in("order_id", orderCodes),
        // Logikea parcels live in their own table (customers may read their own rows, same RLS idea as
        // above). Without this, a Logikea customer's account page showed no courier at all.
        // "PENDING-" consignments are placeholders written before the real booking returns.
        // (not in the generated client types yet, hence the untyped call)
        (supabase as unknown as { from: (t: string) => { select: (c: string) => { in: (c: string, v: string[]) => { not: (c: string, op: string, v: string) => PromiseLike<{ data: LogikeaBookingRow[] | null }> } } } })
          .from("logikea_bookings")
          .select("order_id, consignment_no, status, status_history, synced_at")
          .in("order_id", orderCodes)
          .not("consignment_no", "like", "PENDING-%"),
      ]);
      type CourierRowAny = { order_id: string; tracking_number: string; status: string; status_history: unknown; synced_at: string | null; courier: string };
      const allRows: CourierRowAny[] = [
        ...((courierRows || []) as CourierRowAny[]),
        // Logikea history rows are {at, status, message}; the tracking UI wants statusWithCity too.
        ...(logikeaRows || []).map((r) => ({
          order_id: r.order_id,
          tracking_number: r.consignment_no,
          status: r.status,
          status_history: Array.isArray(r.status_history)
            ? (r.status_history as Array<{ at: string; status: string; message?: string }>).map((e) => ({ status: e.status, statusWithCity: e.status, at: e.at, message: e.message }))
            : null,
          synced_at: r.synced_at,
          courier: "logikea",
        })),
      ].sort((x, y) => (x.synced_at ?? "").localeCompare(y.synced_at ?? ""));
      // Rows are ascending by synced_at, so the last write per order_id wins —
      // i.e. the most recently synced booking (handles re-booked orders that
      // have more than one booking row, including one switched between couriers).
      for (const c of allRows) {
        courierMap[c.order_id as string] = {
          trackingNumber: c.tracking_number,
          status: c.status,
          statusHistory: c.status_history as Array<{ status: string; statusWithCity: string; at: string }> | null,
          provider: c.courier,
        };
      }
    }

    setOrders(
      mergedOrders.map((r: Database["public"]["Tables"]["orders"]["Row"]) => ({
        id: r.order_code,
        placed: r.placed,
        eta: r.eta,
        status: r.status,
        progress: r.progress,
        address: r.address,
        city: r.city || undefined,
        landmark: r.landmark || undefined,
        customerName: r.customer_name || undefined,
        payment: r.payment,
        items:
          (r.items as Array<{ id: string; qty: number; size?: string; unit_price?: number }>) || [],
        subtotal: r.subtotal,
        shipping: r.shipping,
        total: r.total,
        // discount / promo columns exist on orders (select "*" returns them) but
        // are missing from the generated Database types, hence the cast.
        discount: (r as { discount?: number | null }).discount ?? 0,
        promoDiscount: (r as { promo_discount?: number | null }).promo_discount ?? 0,
        promoCode: (r as { promo_code?: string | null }).promo_code ?? null,
        replacesOrderId: r.replaces_order_id,
        replacementBalanceDue: r.replacement_balance_due,
        rider: (r.rider as { name?: string; phone?: string } | undefined) || undefined,
        product_reviews: reviewMap[r.order_code] || {},
        courier: courierMap[r.order_code] || null,
      })),
    );
  }, []);

  const submitOrderReview = useCallback(
    async (orderId: string, productId: string, rating: number, comment: string) => {
      const supabase = await getSupabase();
      const {
        data: { user: authUser },
      } = await supabase.auth.getUser();
      if (!authUser) throw new Error("Not authenticated");
      const { error } = await supabase
        .from("order_reviews")
        .upsert(
          { order_code: orderId, product_id: productId, user_id: authUser.id, rating, comment },
          { onConflict: "order_code,user_id,product_id" },
        );
      if (error) throw error;
      setOrders((prev) =>
        prev.map((o) =>
          o.id === orderId
            ? {
                ...o,
                product_reviews: {
                  ...(o.product_reviews || {}),
                  [productId]: { rating, comment },
                },
              }
            : o,
        ),
      );
    },
    [],
  );

  useEffect(() => {
    let unsubscribe: (() => void) | undefined;
    let cancelled = false;

    const initAuth = async () => {
      const supabase = await getSupabase();
      if (cancelled) return;

      const { data: sub } = supabase.auth.onAuthStateChange(
        (
          _e: string,
          session: {
            user?: { id: string; email?: string | null; user_metadata?: Record<string, any> };
          } | null,
        ) => {
          const sUser = session?.user;
          if (!sUser) {
            setUser(null);
            setOrders([]);
            setOrdersLoaded(false);
            return;
          }
          setTimeout(async () => {
            const { data: prof } = await supabase
              .from("profiles")
              .select("first_name,last_name,email,role")
              .eq("id", sUser.id)
              .maybeSingle();
            const fullName = sUser.user_metadata?.full_name || sUser.user_metadata?.name || "";
            const [metaFirst = "", ...metaRest] = fullName.trim().split(" ");
            const metaLast = metaRest.join(" ");
            const firstName =
              prof?.first_name || sUser.user_metadata?.first_name || metaFirst || "Friend";
            const lastName = prof?.last_name || sUser.user_metadata?.last_name || metaLast || "";
            const initials = ((firstName[0] || "U") + (lastName[0] || "")).toUpperCase();
            const role =
              (prof as { role?: "customer" | "staff" | "admin" } | null)?.role || "customer";
            setUser({ firstName, lastName, email: sUser.email || "", initials, role });
            loadOrders(sUser.id, sUser.email || prof?.email || undefined);
          }, 0);
        },
      );
      unsubscribe = () => {
        sub.subscription.unsubscribe();
      };

      const {
        data: { session },
      } = await supabase.auth.getSession();

      if (cancelled) return;

      if (session?.user) {
        const sUser = session.user;
        const { data: prof } = await supabase
          .from("profiles")
          .select("first_name,last_name,email,role")
          .eq("id", sUser.id)
          .maybeSingle();
        const fullName = sUser.user_metadata?.full_name || sUser.user_metadata?.name || "";
        const [metaFirst = "", ...metaRest] = fullName.trim().split(" ");
        const metaLast = metaRest.join(" ");
        const firstName =
          prof?.first_name || sUser.user_metadata?.first_name || metaFirst || "Friend";
        const lastName = prof?.last_name || sUser.user_metadata?.last_name || metaLast || "";
        const initials = ((firstName[0] || "U") + (lastName[0] || "")).toUpperCase();
        const role = (prof as { role?: "customer" | "staff" | "admin" } | null)?.role || "customer";
        setUser({ firstName, lastName, email: sUser.email || "", initials, role });
        loadOrders(sUser.id, sUser.email || prof?.email || undefined);
      } else {
        setOrdersLoaded(true);
      }
      setAuthReady(true);
    };

    const cancelSchedule = scheduleIdleTask(() => {
      void initAuth();
    });

    return () => {
      cancelled = true;
      cancelSchedule();
      unsubscribe?.();
    };
  }, [loadOrders]);

  // A product can go out of stock (with blocking on) while it's already sitting
  // in a saved cart — drop those lines once the live catalog has loaded so the
  // customer can't reach checkout with an item place-order would reject.
  useEffect(() => {
    if (!productsLoaded) return;
    const blocked = new Set(products.filter(isOutOfStockBlocked).map((p) => p.id));
    if (blocked.size === 0) return;
    setCart((c) => (c.some((x) => blocked.has(x.id)) ? c.filter((x) => !blocked.has(x.id)) : c));
  }, [productsLoaded, products]);

  const cartCount = cart.reduce((s, c) => s + c.qty, 0);
  const [cartOpen, setCartOpen] = useState(false);

  // Guards against rapid repeat taps on "Add to cart" (the product page has
  // both a main and a sticky CTA calling this, and a laggy in-app browser
  // with no immediate feedback reliably gets double/triple-tapped) — without
  // this, each extra tap both adds another unit silently and fires another
  // duplicate AddToCart event to Meta.
  const lastAddRef = useRef<Map<string, number>>(new Map());
  const ADD_TO_CART_COOLDOWN_MS = 1500;

  const addToCart = (p: Product, qty = 1, size?: string) => {
    if (isOutOfStockBlocked(p)) {
      push(`${p.name} is out of stock`, { tone: "red" });
      return;
    }
    const normalizedSize =
      size || (p.size_options && p.size_options.length > 0 ? p.size_options[0].size : undefined);
    const dedupeKey = `${p.id}::${normalizedSize || ""}`;
    const now = Date.now();
    if (now - (lastAddRef.current.get(dedupeKey) || 0) < ADD_TO_CART_COOLDOWN_MS) return;
    lastAddRef.current.set(dedupeKey, now);

    const unitPrice = getUnitPrice(p, normalizedSize);
    const safeQty = Math.min(MAX_QTY_PER_PRODUCT, Math.max(1, Number(qty) || 1));
    let addedQty = 0;
    let hitLimit = false;

    setCart((c) => {
      const i = c.findIndex((x) => x.id === p.id && x.size === normalizedSize);
      if (i >= 0) {
        const currentQty = Math.max(1, Number(c[i].qty) || 1);
        const nextQty = Math.min(MAX_QTY_PER_PRODUCT, currentQty + safeQty);
        addedQty = Math.max(0, nextQty - currentQty);
        hitLimit = nextQty >= MAX_QTY_PER_PRODUCT;
        if (addedQty === 0) return c;
        return c.map((x, idx) => (idx === i ? { ...x, qty: nextQty } : x));
      }

      const initialQty = Math.min(MAX_QTY_PER_PRODUCT, safeQty);
      addedQty = initialQty;
      hitLimit = initialQty >= MAX_QTY_PER_PRODUCT;
      return [
        ...c,
        { id: p.id, qty: initialQty, ...(normalizedSize ? { size: normalizedSize } : {}) },
      ];
    });

    if (addedQty > 0) {
      trackMetaEvent(
        "AddToCart",
        {
          content_ids: [p.id],
          content_name: p.name,
          content_type: "product",
          content_category: p.category_name || p.cat,
          brand: p.brand,
          num_items: addedQty,
          contents: [{ id: p.id, quantity: addedQty, item_price: toMetaValue(unitPrice) }],
          value: toMetaValue(unitPrice * addedQty),
          currency: "PKR",
          // Local only (meta-track keeps it in meta_events.event_detail and does not forward it to Meta): the admin
          // live feed shows the unit price and the chosen size next to the product.
          detail: { price: String(toMetaValue(unitPrice)), ...(normalizedSize ? { variant: normalizedSize } : {}) },
        },
        {
          userData: { email: user?.email },
        },
      );
      push(`Added ${p.name} to cart`);
      // Surface the cart instead of leaving the shopper on the product page
      // with nothing but a toast — the drawer's own "Checkout" button is the
      // next step toward actually completing the order.
      // Let the fly-to-cart thumbnail land before the drawer covers the cart icon.
      const flyDetail: CartAddDetail = { image: p.image_url ?? null };
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(CART_ADD_EVENT, { detail: flyDetail }));
      }
      if (flyDetail.handled) window.setTimeout(() => setCartOpen(true), CART_FLY_MS - 100);
      else setCartOpen(true);
    }

    if (hitLimit) {
      push(`Maximum ${MAX_QTY_PER_PRODUCT} units allowed per product.`);
    }
  };

  const removeFromCart = (p: Product, qty: number, size?: string) => {
    setCart((c) => c.filter((x) => !(x.id === p.id && x.size === size)));

    const unitPrice = getUnitPrice(p, size);
    trackMetaEvent(
      "RemoveFromCart",
      {
        content_ids: [p.id],
        content_name: p.name,
        content_type: "product",
        content_category: p.category_name || p.cat,
        brand: p.brand,
        num_items: qty,
        contents: [{ id: p.id, quantity: qty, item_price: toMetaValue(unitPrice) }],
        value: toMetaValue(unitPrice * qty),
        currency: "PKR",
      },
      {
        userData: { email: user?.email },
      },
    );
  };

  const onSignOut = async () => {
    const supabase = await getSupabase();
    await supabase.auth.signOut();
    setUser(null);
    setOrders([]);
    setOrdersLoaded(false);
    push("Signed out");
  };

  const isAdmin = user?.role === "admin" || user?.role === "staff";

  // Load products from database once on mount
  useEffect(() => {
    let cancelled = false;

    const loadProducts = async () => {
      const supabase = await getSupabase();
      const { data, error } = await supabase
        .from("products")
        .select("*, categories(name)")
        .eq("active", true)
        .order("sort_order", { ascending: true });

      if (cancelled) return;

      if (!error && data && data.length > 0) {
        setProducts(
          data.map((r: ProductRecord) => ({
            id: r.id,
            name: r.name,
            brand: r.brand,
            cat: r.cat,
            category_name: r.categories?.name ?? undefined,
            price: r.price,
            was: r.was ?? undefined,
            rating: Number(r.rating),
            reviews: r.reviews,
            sales_count: Number(r.sales_count ?? 0),
            delivered_sales_count: Number(r.delivered_sales_count ?? 0),
            confirmed_sales_count: Number(r.confirmed_sales_count ?? 0),
            daraz_delivered_sales_count: Number(r.daraz_delivered_sales_count ?? 0),
            stock: r.stock,
            stock_count: Number(r.stock_count ?? 0),
            block_when_out_of_stock: r.block_when_out_of_stock ?? false,
            tags: r.tags ?? [],
            blurb: r.blurb,
            features: Array.isArray(r.features) ? r.features : [],
            swatch: r.swatch,
            image_url: r.image_url ?? undefined,
            gallery_images: Array.isArray(r.gallery_images) ? r.gallery_images : [],
            gallery_videos: Array.isArray(r.gallery_videos) ? r.gallery_videos : [],
            size_chart_image: r.size_chart_image ?? undefined,
            size_options: normalizeSizeOptions(
              Array.isArray(r.size_options)
                ? (r.size_options as Array<{ size?: string; price?: number }>)
                : [],
            ),
            variant_options: normalizeVariantOptions(
              Array.isArray(r.variant_options)
                ? (r.variant_options as Array<{ name?: string; price?: number }>)
                : [],
            ),
          })),
        );
      }
      setProductsLoaded(true);
    };

    const cancelSchedule = scheduleIdleTask(() => {
      void loadProducts();
    });

    return () => {
      cancelled = true;
      cancelSchedule();
    };
  }, []);

  // Load categories from database once on mount
  useEffect(() => {
    let cancelled = false;

    const loadCategories = async () => {
      const supabase = await getSupabase();
      const { data, error } = await supabase
        .from("categories")
        .select("id, name, slug, sort_order, image_url, top_category")
        .order("sort_order", { ascending: true })
        .order("name", { ascending: true });

      if (cancelled) return;

      if (error) {
        push(error.message || "Failed to load categories", { tone: "red" });
      }

      if (!error && data && data.length > 0) {
        const normalizedCategoryName = (name: string) => {
          if (name.trim().toLowerCase() === "disposible items") return "Disposable Items";
          return name;
        };

        const storefrontCategories: Category[] = [
          { id: "all", name: "All products", count: 0 },
          ...data.map((category: CategoryRecord) => ({
            id: category.slug,
            name: normalizedCategoryName(category.name),
            count: 0,
            image_url: category.image_url,
            top_category: category.top_category,
          })),
        ];
        setCategories(storefrontCategories);
      }

      setCategoriesLoaded(true);
    };

    const cancelSchedule = scheduleIdleTask(() => {
      void loadCategories();
    });

    return () => {
      cancelled = true;
      cancelSchedule();
    };
  }, []);

  return (
    <WcmContext.Provider
      value={{
        theme,
        toggleTheme,
        user,
        isAdmin,
        authReady,
        setUser,
        authOpen,
        setAuthOpen,
        onSignOut,
        cart,
        setCart,
        cartOpen,
        setCartOpen,
        cartCount,
        addToCart,
        removeFromCart,
        wishlist,
        toggleWishlist,
        products,
        productsLoaded,
        categories,
        categoriesLoaded,
        orders,
        setOrders,
        ordersLoaded,
        loadOrders,
        submitOrderReview,
        checkoutData,
        setCheckoutData,
        successOrder,
        setSuccessOrder,
        push,
        Toaster,
      }}
    >
      {children}
    </WcmContext.Provider>
  );
}
