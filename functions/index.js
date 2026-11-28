const crypto = require("crypto");
const functions = require("firebase-functions");
const admin = require("firebase-admin");

if (!admin.apps.length) {
  admin.initializeApp();
}
const db = admin.firestore();

function timingSafeMatch(expected, actual) {
  if (typeof expected !== "string" || typeof actual !== "string") return false;
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(actual, "utf8");
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

// Store this value in Firebase Secret Manager; never commit webhook secrets.
exports.autoVerifyUpiWebhook = functions.runWith({ secrets: ["UPI_WEBHOOK_SECRET"] }).https.onRequest(async (req, res) => {
  if (req.method !== "POST") {
    return res.status(405).send("Method Not Allowed");
  }

  // 1. Authorization check (header-only, constant-time comparison)
  const incomingSecret = req.get("x-webhook-secret") || "";
  if (!process.env.UPI_WEBHOOK_SECRET || !timingSafeMatch(process.env.UPI_WEBHOOK_SECRET, incomingSecret)) {
    return res.status(401).send("Unauthorized request");
  }

  const rawMessage = typeof req.body?.messageText === "string" ? req.body.messageText : "";
  if (!rawMessage) {
    return res.status(400).send("Missing messageText");
  }

  // 2. Extract Order Code (matches AT followed by 4 digits, e.g., AT4821 or AT-4821)
  const orderMatch = rawMessage.match(/AT-?(\d{4})/i);
  // Extract amount paid (matches Rs. 20, INR 20, or ₹20)
  const amountMatch = rawMessage.match(/(?:Rs\.?|INR|\u20B9)\s*([\d.]+)/i);

  if (!orderMatch) {
    return res.status(200).send("No order code found in email body.");
  }
  if (!amountMatch) {
    return res.status(200).send("No payment amount found in email body.");
  }

  const orderId = "AT" + orderMatch[1];
  const paidAmount = parseFloat(amountMatch[1]);
  if (!Number.isFinite(paidAmount) || paidAmount <= 0) {
    return res.status(400).send("Invalid payment amount.");
  }

  try {
    const orderRef = db.collection("payment_orders").doc(orderId);
    const orderDoc = await orderRef.get();

    if (!orderDoc.exists) {
      return res.status(200).send(`Order ${orderId} not found in database.`);
    }

    const orderData = orderDoc.data();
    if (orderData.status === "approved") {
      return res.status(200).send(`Order ${orderId} already approved.`);
    }

    // Prevent underpayment attacks (e.g. paying ₹1 with the note)
    if (paidAmount < (orderData.amount || 20)) {
      await orderRef.update({
        status: "flagged_underpaid",
        receivedAmount: paidAmount,
        flaggedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      return res.status(200).send("Underpaid transaction flagged.");
    }

    // 3. Mark order as approved
    await orderRef.update({
      status: "approved",
      receivedAmount: paidAmount,
      approvedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    // 4. Unlock student's account
    await db.collection("users").doc(orderData.uid).set({
      isPro: true,
      role: "pro",
      unlockedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });

    return res.status(200).send(`Order ${orderId} verified and student unlocked!`);
  } catch (err) {
    console.error("Auto-verification error:", err);
    return res.status(500).send("Internal server error");
  }
});
