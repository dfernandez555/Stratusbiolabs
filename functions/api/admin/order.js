// Cloudflare Pages Function — admin order detail + state actions.
//
// GET  /api/admin/order?orderId=SB-123456
//      Returns the full order record from KV. Used by the admin "Order Details" modal.
//
// POST /api/admin/order
//      Body: { orderId, action, reason? }
//      action ∈ { 'unmark_paid', 'cancel', 'retry_rapid_cancel', 'confirm_rapid_cancel' }
//
//      'unmark_paid' — flips paymentStatus back to 'awaiting_payment' and re-blocks
//                      Rapid dispatch. Only valid if the order isn't yet dispatched
//                      (we don't want to silently revert a shipment).
//
//      'cancel'      — sets status='cancelled', paymentStatus='cancelled',
//                      rapidStatus='cancelled'. If the order was already dispatched
//                      to Rapid, the caller is warned client-side that they must
//                      also cancel manually in the Rapid CRM. We don't attempt
//                      auto-cancel via SOAP because Rapid's cancellation flow has
//                      side effects (refunds, restocking) that should be a human
//                      decision.
//
//      'retry_rapid_cancel'   — re-sends the cancel to Rapid for an order that is
//                               cancelled here but not confirmed there.
//
//      'confirm_rapid_cancel' — admin verified the cancel with Rapid directly
//                               (CRM or email). Clears the unconfirmed warning.
//
// All actions stamp an audit trail (cancelledAt, unmarkedPaidAt) so we can
// reconstruct order history later if needed.

import { rapidCancelOrder, rapidCancelState, orderIdToRapidNumeric } from "../../_lib/rapid.js";
import { sendRapidDoNotShipEmail } from "../../_lib/resend.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}
function unauth() { return json({ ok: false, error: "Unauthorized" }, 401); }
function clean(s, max = 200) { return typeof s === "string" ? s.replace(/[\x00-\x1F\x7F]/g, "").trim().slice(0, max) : ""; }

function isAuthed(request, env, bodyPwd) {
  if (!env.ADMIN_PASSWORD) return false;
  const hdr = request.headers.get("X-Admin-Password") || "";
  return (hdr === env.ADMIN_PASSWORD) || (bodyPwd === env.ADMIN_PASSWORD);
}

// Record the outcome of a cancel request to Rapid on the order.
function stampRapidCancel(order, result) {
  order.rapidCancelAttemptedAt = new Date().toISOString();
  order.rapidCancelSynced = result.ok || null;
  order.rapidCancelError = result.ok ? null : result.error;
  if (result.ok) {
    order.rapidCancelConfirmedAt = order.rapidCancelAttemptedAt;
    order.rapidCancelConfirmedBy = "rapid_api";
  }
}

// ── GET: fetch full order detail ────────────────────────────────────
export async function onRequestGet({ request, env }) {
  if (!isAuthed(request, env, null)) return unauth();
  if (!env.STRATUS_DATA) return json({ ok: false, error: "Storage not configured" }, 503);

  const url = new URL(request.url);
  const orderId = clean(url.searchParams.get("orderId"), 40);
  if (!orderId) return json({ ok: false, error: "Missing orderId" }, 400);

  const raw = await env.STRATUS_DATA.get(`order:${orderId}`);
  if (!raw) return json({ ok: false, error: "Order not found" }, 404);

  let order;
  try { order = JSON.parse(raw); }
  catch { return json({ ok: false, error: "Order record corrupted" }, 500); }

  return json({ ok: true, order: { ...order, rapidCancelState: rapidCancelState(order) } });
}

// ── POST: state actions ─────────────────────────────────────────────
export async function onRequestPost({ request, env }) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }

  if (!isAuthed(request, env, body?.adminPassword)) return unauth();
  if (!env.STRATUS_DATA) return json({ ok: false, error: "Storage not configured" }, 503);

  const orderId = clean(body?.orderId, 40);
  const action = clean(body?.action, 30);
  const reason = clean(body?.reason, 400);

  if (!orderId) return json({ ok: false, error: "Missing orderId" }, 400);
  if (!["unmark_paid", "cancel", "retry_rapid_cancel", "confirm_rapid_cancel"].includes(action)) {
    return json({ ok: false, error: "Invalid action." }, 400);
  }

  const raw = await env.STRATUS_DATA.get(`order:${orderId}`);
  if (!raw) return json({ ok: false, error: "Order not found" }, 404);
  const order = JSON.parse(raw);

  const now = new Date().toISOString();

  if (action === "unmark_paid") {
    if (order.paymentStatus !== "paid") {
      return json({ ok: false, error: `Cannot un-mark paid: order is in state '${order.paymentStatus || "unknown"}'.` }, 409);
    }
    if (order.rapidStatus === "dispatched") {
      return json({
        ok: false,
        error: "Order has already been dispatched to Rapid. Un-mark paid is no longer safe — use Cancel Order instead (and also cancel manually in the Rapid CRM).",
      }, 409);
    }
    // Push it back into awaiting_payment state
    order.paymentStatus = "awaiting_payment";
    order.rapidStatus = "blocked_pending_payment";
    order.rapidError = null;
    order.unmarkedPaidAt = now;
    order.previousPaymentChannel = order.paymentChannel || null;
    order.previousPaymentReference = order.paymentReference || null;
    // Keep audit trail but clear the active reference/channel so they get re-entered next time
    order.paymentChannel = null;
    order.paymentReference = null;
    order.paymentReceivedAt = null;

    await env.STRATUS_DATA.put(`order:${orderId}`, JSON.stringify(order));
    return json({ ok: true, orderId, action: "unmark_paid", newPaymentStatus: "awaiting_payment" });
  }

  if (action === "cancel") {
    // Cancellation is allowed from any live state — admin's call. Repeating it
    // would lose track of whether the order had reached Rapid.
    if (order.status === "cancelled") {
      return json({ ok: false, error: "Order is already cancelled." }, 409);
    }
    const wasDispatched = order.rapidStatus === "dispatched";
    const wasInRapidQueue = wasDispatched || order.rapidStatus === "dispatching" || order.rapidStatus === "failed";

    // Attempt to cancel on the Rapid side if the order made it (or tried to
    // make it) into Rapid's queue. Skipped for orders that were blocked
    // pending payment — they never reached Rapid so there's nothing to cancel
    // there.
    let rapidCancelled = false;
    let rapidCancelError = null;
    if (wasInRapidQueue) {
      const result = await rapidCancelOrder(env, orderIdToRapidNumeric(orderId));
      // On failure we still proceed with the local cancel below. The order
      // stays flagged as unconfirmed in admin until Rapid confirms.
      stampRapidCancel(order, result);
      rapidCancelled = result.ok;
      if (!result.ok) rapidCancelError = result.error;
    }

    order.status = "cancelled";
    order.paymentStatus = "cancelled";
    order.rapidStatus = wasDispatched ? "dispatched_then_cancelled" : "cancelled";
    order.cancelledAt = now;
    if (reason) order.cancelReason = reason;

    // Save first so a slow or failed email can't lose the cancellation.
    await env.STRATUS_DATA.put(`order:${orderId}`, JSON.stringify(order));
    if (rapidCancelError) {
      await sendRapidDoNotShipEmail(env, { order });
      await env.STRATUS_DATA.put(`order:${orderId}`, JSON.stringify(order));
    }

    return json({
      ok: true,
      orderId,
      action: "cancel",
      wasDispatched,
      rapidCancelled,                  // true if SOAP cancel succeeded
      rapidCancelError,                // populated if SOAP cancel failed
      rapidEmailed: !!order.rapidCancelEmailSentAt,  // DO NOT SHIP backup email went out
      warning: rapidCancelError
        ? `Rapid SOAP cancel failed: ${rapidCancelError}. Verify the order is cancelled in the Rapid CRM manually.`
        : null,
    });
  }

  // Remaining actions settle a cancel that Rapid hasn't confirmed.
  if (rapidCancelState(order) !== "unconfirmed") {
    return json({ ok: false, error: "This order has no unconfirmed Rapid cancellation." }, 409);
  }

  if (action === "retry_rapid_cancel") {
    const result = await rapidCancelOrder(env, orderIdToRapidNumeric(orderId));
    stampRapidCancel(order, result);
    if (!result.ok) await sendRapidDoNotShipEmail(env, { order });
    await env.STRATUS_DATA.put(`order:${orderId}`, JSON.stringify(order));
    return json({ ok: true, orderId, action, rapidCancelled: result.ok, rapidEmailed: !!order.rapidCancelEmailSentAt, rapidCancelError: result.ok ? null : result.error });
  }

  if (action === "confirm_rapid_cancel") {
    order.rapidCancelConfirmedAt = now;
    order.rapidCancelConfirmedBy = "admin";
    await env.STRATUS_DATA.put(`order:${orderId}`, JSON.stringify(order));
    return json({ ok: true, orderId, action });
  }
}
