const { admin, db, messaging, authenticate, readBody } = require('./firebase');

const WINDOW_MS = 15 * 60 * 1000;
const FRESH_ACCOUNT_MS = 15 * 60 * 1000;
const BUCKET_MS = 10 * 1000;
const SAFE_KEY = /^[A-Za-z0-9._-]+$/;
const DEAD_TOKEN_CODES = [
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token'
];

function toStringData(data) {
  return Object.fromEntries(
    Object.entries(data || {}).map(([key, value]) => [key, value == null ? '' : String(value)])
  );
}

async function claim(key) {
  try {
    await db.collection('notified').doc(key).create({ at: Date.now() });
    return true;
  } catch (error) {
    if (error.code === 6 || /ALREADY_EXISTS/.test(String(error.message))) return false;
    throw error;
  }
}

function release(key) {
  return db.collection('notified').doc(key).delete().catch(() => {});
}

async function handleUpdate(uid, body) {
  const packageName = String(body.packageName || '').trim();
  if (!packageName || !SAFE_KEY.test(packageName)) {
    return { status: 400, body: { error: 'packageName is required' } };
  }

  const snapshot = await db.collection('apps').doc(packageName).get();
  if (!snapshot.exists) return { status: 404, body: { error: 'app not found' } };

  const app = snapshot.data() || {};
  if (app.developerUid !== uid) return { status: 403, body: { error: 'forbidden' } };
  if (Date.now() - Number(app.updatedAt || 0) > WINDOW_MS) {
    return { status: 200, body: { skipped: 'old' } };
  }

  const key = `update_${packageName}_${app.versionCode || 0}_${app.updatedAt || 0}`;
  if (!(await claim(key))) return { status: 200, body: { skipped: 'duplicate' } };

  try {
    await messaging.send({
      topic: `app_${packageName}`,
      data: toStringData({
        type: 'app_update',
        packageName,
        appName: app.appName || packageName,
        versionName: app.versionName || '',
        versionCode: app.versionCode || 0,
        whatsNew: app.whatsNew || '',
        sentAt: Date.now()
      }),
      android: {
        priority: 'high',
        ttl: 24 * 60 * 60 * 1000,
        collapseKey: `update_${packageName}`
      }
    });
  } catch (error) {
    await release(key);
    throw error;
  }

  return { status: 200, body: { sent: [`app_${packageName}`] } };
}

async function handleAccount(uid, body) {
  const fcmToken = String(body.fcmToken || '').trim();
  if (!fcmToken) return { status: 400, body: { error: 'fcmToken is required' } };

  const appName = String(body.appName || 'Doroi').trim().slice(0, 60) || 'Doroi';
  const now = Date.now();

  let event = 'login';
  if (body.event === 'signup') {
    const record = await admin.auth().getUser(uid);
    const createdAt = Date.parse(record.metadata.creationTime);
    if (Number.isFinite(createdAt) && now - createdAt < FRESH_ACCOUNT_MS) event = 'signup';
  }

  const key = `account_${uid}_${event}_${Math.floor(now / BUCKET_MS)}`;
  if (!(await claim(key))) return { status: 200, body: { skipped: 'duplicate' } };

  const title = event === 'signup' ? `Welcome to ${appName}` : `Welcome back to ${appName}`;
  const text = event === 'signup'
    ? `You just created an account on ${appName}`
    : `You just signed in to ${appName}`;
  const id = `account_${event}_${now}`;

  const userRef = db.collection('Users').doc(uid);
  const noteRef = userRef.collection('notifications').doc(id);

  const sending = messaging.send({
    token: fcmToken,
    data: toStringData({
      type: event,
      title,
      body: text,
      appName,
      uid,
      notificationId: id,
      createdAt: now
    }),
    android: { priority: 'high', ttl: 60 * 60 * 1000 }
  });

  const saving = Promise.all([
    noteRef.set({
      type: event,
      title,
      body: text,
      appName,
      packageName: '',
      versionName: '',
      whatsNew: '',
      createdAt: now,
      read: false
    }),
    userRef.set({ fcmTokens: admin.firestore.FieldValue.arrayUnion(fcmToken) }, { merge: true })
  ]);

  const [sent, saved] = await Promise.allSettled([sending, saving]);

  if (sent.status === 'rejected') {
    const cleanup = [noteRef.delete().catch(() => {}), release(key)];
    if (DEAD_TOKEN_CODES.includes(sent.reason && sent.reason.code)) {
      cleanup.push(
        userRef
          .set({ fcmTokens: admin.firestore.FieldValue.arrayRemove(fcmToken) }, { merge: true })
          .catch(() => {})
      );
    }
    await Promise.all(cleanup);
    throw sent.reason;
  }

  if (saved.status === 'rejected') throw saved.reason;

  return { status: 200, body: { ok: true, id, event, delivered: true } };
}

async function handle(req, res, forcedType) {
  if (req.method === 'GET') return res.status(200).json({ ok: true });
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'method not allowed' });
  }

  const decoded = await authenticate(req);
  if (!decoded) return res.status(401).json({ error: 'unauthorized' });

  try {
    const body = readBody(req);
    const type = forcedType || body.type || (body.packageName ? 'update' : body.event ? 'account' : '');

    let result;
    if (type === 'update') {
      result = await handleUpdate(decoded.uid, body);
    } else if (type === 'account') {
      result = await handleAccount(decoded.uid, body);
    } else {
      result = { status: 400, body: { error: 'bad request' } };
    }

    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error('notify error', error);
    return res.status(500).json({ error: 'server error', message: String(error && error.message) });
  }
}

module.exports = { handle };