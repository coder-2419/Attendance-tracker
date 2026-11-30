const crypto = require("crypto");
const functions = require("firebase-functions/v1");
const { onSchedule } = require("firebase-functions/v2/scheduler");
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

function getLocalClockForZone(timeZone) {
  const safeZone = timeZone || "UTC";
  try {
    const now = new Date();
    const dateFmt = new Intl.DateTimeFormat("en-CA", { timeZone: safeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    const weekdayFmt = new Intl.DateTimeFormat("en-US", { timeZone: safeZone, weekday: "long" });
    const timeFmt = new Intl.DateTimeFormat("en-GB", { timeZone: safeZone, hour: "2-digit", minute: "2-digit", hour12: false });
    const dateStr = dateFmt.format(now);
    const dayName = weekdayFmt.format(now);
    const [hh, mm] = timeFmt.format(now).split(":").map(Number);
    return { dateStr, dayName, nowMinutes: (hh || 0) * 60 + (mm || 0) };
  } catch {
    const now = new Date();
    const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    return {
      dateStr: now.toISOString().slice(0, 10),
      dayName: days[now.getUTCDay()],
      nowMinutes: now.getUTCHours() * 60 + now.getUTCMinutes()
    };
  }
}

exports.sendAttendancePushReminders = onSchedule("every 5 minutes", async () => {
  const snapshot = await db.collectionGroup("push_devices").get();
  if (snapshot.empty) return;

  const jobs = [];
  snapshot.forEach(docSnap => {
    const data = docSnap.data() || {};
    const token = data.token;
    const prefs = data.prefs || {};
    if (!token || (!prefs.preClass && !prefs.endOfDay)) return;

    const { dateStr, dayName, nowMinutes } = getLocalClockForZone(data.timeZone);
    if (dayName === "Sunday") return;
    if (data.stoppedDate && dateStr >= data.stoppedDate) return;
    if (Array.isArray(data.holidays) && data.holidays.includes(dateStr)) return;

    const existingSent = data.sentKeys && typeof data.sentKeys === "object" ? data.sentKeys : {};
    const prunedSent = {};
    Object.entries(existingSent).forEach(([k, v]) => {
      if (k.startsWith(dateStr)) prunedSent[k] = v;
    });

    const slots = (data.weeklySlots && Array.isArray(data.weeklySlots[dayName])) ? data.weeklySlots[dayName] : [];
    const notificationsToSend = [];

    if (prefs.preClass) {
      slots.forEach(slot => {
        if (!slot || !slot.start) return;
        const [sh, sm] = String(slot.start).split(":").map(Number);
        const startMins = (sh || 0) * 60 + (sm || 0);
        const diff = startMins - nowMinutes;
        const key = `${dateStr}_pre_${slot.courseName || "cls"}_${slot.start}`;
        if (diff > 0 && diff <= 10 && !prunedSent[key]) {
          const meta = [slot.room, slot.professor].filter(Boolean).join(" · ");
          notificationsToSend.push({
            key,
            title: `Class in ${diff} min: ${slot.courseName || "Class"}`,
            body: `${slot.start}${meta ? ` · ${meta}` : ""}`
          });
        }
      });
    }

    if (prefs.endOfDay && nowMinutes >= 17 * 60 && nowMinutes < 17 * 60 + 15) {
      const eodKey = `${dateStr}_eod_daily`;
      if (slots.length > 0 && !prunedSent[eodKey]) {
        notificationsToSend.push({
          key: eodKey,
          title: "Check Today's Attendance",
          body: "Open Attendance Tracker to review any unmarked classes before they finalize absent."
        });
      }
    }

    if (!notificationsToSend.length) return;
    jobs.push((async () => {
      let updated = false;
      for (const item of notificationsToSend) {
        try {
          await admin.messaging().send({
            token,
            notification: { title: item.title, body: item.body },
            webpush: { notification: { icon: "./icon-192.png", badge: "./icon-192.png" }, fcmOptions: { link: "./" } }
          });
          prunedSent[item.key] = true;
          updated = true;
        } catch (err) {
          if (err?.code === "messaging/registration-token-not-registered" || err?.code === "messaging/invalid-registration-token") {
            await docSnap.ref.delete().catch(() => {});
            return;
          }
        }
      }
      if (updated) {
        await docSnap.ref.update({ sentKeys: prunedSent, updatedAt: admin.firestore.FieldValue.serverTimestamp() }).catch(() => {});
      }
    })());
  });

  await Promise.allSettled(jobs);
});
