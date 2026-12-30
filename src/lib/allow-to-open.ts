// Remembers that the shopper pressed "Want to open the parcel before paying?" during this checkout, so the order is
// placed with allow_to_open set. Kept per tab, and ignored after a day.
const KEY = "wcm_allow_to_open_asked";
const WINDOW_MS = 24 * 60 * 60 * 1000;

export function rememberAllowToOpenAsked() {
  try {
    sessionStorage.setItem(KEY, String(Date.now()));
  } catch {
    /* storage blocked: staff still see the WhatsApp message */
  }
}

export function askedToAllowOpen(): boolean {
  try {
    const at = Number(sessionStorage.getItem(KEY));
    return at > 0 && Date.now() - at < WINDOW_MS;
  } catch {
    return false;
  }
}

export function forgetAllowToOpenAsked() {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    /* nothing to clear */
  }
}
