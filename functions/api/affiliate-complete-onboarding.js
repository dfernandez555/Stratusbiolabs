// Cloudflare Pages Function — finalize an affiliate's onboarding after
// they click the setup link in the welcome email.
//
// POST /api/affiliate-complete-onboarding
// Body: {
//   affiliateId, token,
//   platform, handle, audienceSize, otherLinks,
//   phone, address, address2, city, state, zip, country,
//   payoutMethod, payoutHandle
// }
//
// Flow:
//   1. Validate (affiliateId, token) against the stored affiliate record's
//      `setupToken`. Constant-time comparison so we don't leak via timing.
//   2. Validate required fields server-side (UI may be bypassed).
//   3. Update the affiliate record with the full profile.
//   4. Update the linked personal-code promo (`affiliate:<id>.personalPromoCode`)
//      so it knows the expected shipping address — this enables abuse
//      detection in log-order.js.
//   5. Mark the affiliate `status: active` (was `pending_onboarding`).
//   6. Invalidate the setup token so the link can't be re-used.
//
// Returns { ok: true, firstName } so the front-end can personalize the
// confirmation screen.

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function clean(s, max = 200) {
  return typeof s === "string" ? s.replace(/[\x00-\x1F\x7F]/g, "").trim().slice(0, max) : "";
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const VALID_PLATFORMS = ["Instagram", "TikTok", "X / Twitter", "YouTube", "Multiple"];
const VALID_AUDIENCE  = ["Under 5K", "5K – 25K", "25K – 100K", "100K – 500K", "500K+"];
const VALID_PAYOUT    = ["Zelle", "Cash App", "Other"];
const VALID_COUNTRY   = ["United States", "Canada"];

export async function onRequestPost({ request, env }) {
  if (!env.STRATUS_DATA) return json({ ok: false, error: "Storage not configured" }, 503);

  let body;
  try { body = await request.json(); }
  catch { return json({ ok: false, error: "Invalid JSON" }, 400); }

  const affiliateId = clean(body?.affiliateId, 60);
  const providedToken = clean(body?.token, 80);
  if (!affiliateId || !providedToken) {
    return json({ ok: false, error: "Missing affiliate ID or setup token." }, 400);
  }

  // Load the affiliate record
  const raw = await env.STRATUS_DATA.get(`affiliate:${affiliateId}`);
  if (!raw) return json({ ok: false, error: "Affiliate not found." }, 404);

  let affiliate;
  try { affiliate = JSON.parse(raw); }
  catch { return json({ ok: false, error: "Affiliate record corrupted." }, 500); }

  // Token validation. Same response for "wrong token" and "already onboarded"
  // so we don't reveal status. We also enforce the token is still pending.
  if (!affiliate.setupToken || !timingSafeEqual(affiliate.setupToken, providedToken)) {
    return json({ ok: false, error: "Invalid or expired setup link." }, 401);
  }
  if (affiliate.setupCompletedAt) {
    // Don't allow resubmits — keeps the personal-code address from being
    // re-locked to a different value once Liz has it active.
    return json({ ok: false, error: "Setup has already been completed for this account." }, 409);
  }

  // ── Validate body fields ───────────────────────────────────────
  const platform     = clean(body?.platform, 30);
  const handle       = clean(body?.handle, 60);
  const audienceSize = clean(body?.audienceSize, 20);
  const otherLinks   = clean(body?.otherLinks, 500);

  const phone    = clean(body?.phone, 30);
  const address  = clean(body?.address, 100);
  const address2 = clean(body?.address2, 60);
  const city     = clean(body?.city, 60);
  const state    = clean(body?.state, 4).toUpperCase();
  const zip      = clean(body?.zip, 12);
  const country  = clean(body?.country, 30);

  const payoutMethod = clean(body?.payoutMethod, 30);
  const payoutHandle = clean(body?.payoutHandle, 100);

  if (!VALID_PLATFORMS.includes(platform)) return json({ ok: false, error: "Pick a primary platform." }, 400);
  if (!handle)                              return json({ ok: false, error: "Add your social handle." }, 400);
  if (!VALID_AUDIENCE.includes(audienceSize)) return json({ ok: false, error: "Pick an audience-size range." }, 400);
  if (!phone)                               return json({ ok: false, error: "Phone is required." }, 400);
  if (!address || !city || !state || !zip)  return json({ ok: false, error: "Complete your shipping address." }, 400);
  if (!VALID_COUNTRY.includes(country))     return json({ ok: false, error: "Pick a supported country." }, 400);
  if (!VALID_PAYOUT.includes(payoutMethod)) return json({ ok: false, error: "Pick a payout method." }, 400);
  if (!payoutHandle)                        return json({ ok: false, error: "Add your payout handle." }, 400);

  // ── Update affiliate record ────────────────────────────────────
  const now = new Date().toISOString();
  affiliate.platform = platform;
  affiliate.handle = handle;
  affiliate.audienceSize = audienceSize;
  affiliate.otherLinks = otherLinks;
  affiliate.phone = phone;
  affiliate.shippingAddress = {
    address, address2, city, state, zip, country,
    name: `${affiliate.firstName || ""} ${affiliate.lastName || ""}`.trim(),
  };
  affiliate.payoutMethod = payoutMethod;
  affiliate.payoutHandle = payoutHandle;
  affiliate.status = "active";
  affiliate.setupCompletedAt = now;

  // Invalidate the setup token — replace with a SHORT random sentinel
  // so the same value can't be replayed. We keep a field to record it
  // was completed (above) so admin sees "fully onboarded".
  affiliate.setupToken = null;

  await env.STRATUS_DATA.put(`affiliate:${affiliateId}`, JSON.stringify(affiliate));

  // ── Lock the personal-code promo to her email + address ────────
  // The personal code's promo record is stored at promo:<code>. We update
  // its `expectedEmail` and `expectedAddress` so log-order.js can flag any
  // order using the personal code with mismatched contact info.
  if (affiliate.personalPromoCode) {
    try {
      const pRaw = await env.STRATUS_DATA.get(`promo:${affiliate.personalPromoCode}`);
      if (pRaw) {
        const promo = JSON.parse(pRaw);
        promo.expectedEmail = (affiliate.email || "").toLowerCase();
        promo.expectedAddress = {
          city: city.toLowerCase(),
          state: state.toLowerCase(),
          zip: zip,
          // Street address is stored but not strictly matched (small typo
          // tolerance) — admin can review the flagged order if anything's
          // off. We rely on city + state + ZIP for the automated check.
          address: address.toLowerCase(),
        };
        promo.lockedAt = now;
        await env.STRATUS_DATA.put(`promo:${affiliate.personalPromoCode}`, JSON.stringify(promo));
      }
    } catch (e) {
      console.error("personal-code lock failed:", e);
      // Don't fail the whole onboarding for this; admin can fix manually.
    }
  }

  return json({
    ok: true,
    firstName: affiliate.firstName || null,
    affiliateId,
  });
}
