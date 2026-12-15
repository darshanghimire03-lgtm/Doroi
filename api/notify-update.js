const admin = require("firebase-admin");

function init() {
  if (admin.apps.length) return;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT is not set");
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
}

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    init();

    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token) {
      return res.status(401).json({ error: "Missing token" });
    }

    let decoded;
    try {
      decoded = await admin.auth().verifyIdToken(token);
    } catch (e) {
      return res.status(401).json({ error: "Invalid token" });
    }

    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    const packageName = String(body.packageName || "").trim();
    if (!packageName) {
      return res.status(400).json({ error: "packageName is required" });
    }

    const db = admin.firestore();
    const snap = await db.collection("apps").doc(packageName).get();
    if (!snap.exists) {
      return res.status(404).json({ error: "App not found" });
    }

    const app = snap.data();
    if (app.developerUid !== decoded.uid) {
      return res.status(403).json({ error: "Not your app" });
    }

    const logRef = db.collection("updateNotifications").doc(packageName);
    const log = await logRef.get();
    if (log.exists) {
      const last = log.data();
      if (
        last.versionCode === app.versionCode &&
        last.versionName === app.versionName &&
        last.apkUrl === app.apkUrl
      ) {
        return res.status(200).json({ ok: true, skipped: true });
      }
    }

    await admin.messaging().send({
      topic: `app_${packageName}`,
      data: {
        type: "app_update",
        packageName: packageName,
        appName: String(app.appName || packageName),
        versionName: String(app.versionName || ""),
        versionCode: String(app.versionCode || 0),
        whatsNew: String(app.whatsNew || "").slice(0, 400),
      },
      android: { priority: "high" },
    });

    await logRef.set({
      versionCode: app.versionCode,
      versionName: app.versionName,
      apkUrl: app.apkUrl,
      sentAt: Date.now(),
    });

    return res.status(200).json({ ok: true });
  } catch (e) {
    return res.status(500).json({ error: e.message || "Server error" });
  }
};