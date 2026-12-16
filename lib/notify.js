const { admin, db, rtdb, messaging, authenticate, readBody } = require('./firebase');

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

function safeKey(key) {
  return String(key).replace(/[.#$\[\]\/]/g, '_');
}

async function claim(key) {
  const result = await rtdb
    .ref('notified/' + safeKey(key))
    .transaction((current) => (current ? undefined : true));
  return Boolean(result && result.committed);
}

function release(key) {
  return rtdb.ref('notified/' + safeKey(key)).remove().catch(() => {});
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

async function handlePlatformAdded(uid, body) {
  const packageName = String(body.packageName || '').trim();
  if (!packageName || !SAFE_KEY.test(packageName)) {
    return { status: 400, body: { error: 'packageName is required' } };
  }

  const userSnap = await db.collection('Users').doc(uid).get();
  if (!userSnap.exists) return { status: 200, body: { skipped: 'no_account' } };

  const platform = (userSnap.data() || {}).platform || {};
  if (Object.prototype.hasOwnProperty.call(platform, packageName)) {
    return { status: 200, body: { skipped: 'registered' } };
  }

  const key = `account_${uid}_existing_${packageName}`;
  if (!(await claim(key))) return { status: 200, body: { skipped: 'duplicate' } };

  let appName = packageName;
  let iconUrl = '';
  try {
    const appSnap = await db.collection('apps').doc(packageName).get();
    if (appSnap.exists) {
      const app = appSnap.data() || {};
      appName = String(app.appName || '').trim().slice(0, 60) || packageName;
      const icon = String(app.iconUrl || '').trim();
      iconUrl = /^https?:\/\//i.test(icon) ? icon : '';
    }
  } catch (error) {
    appName = packageName;
    iconUrl = '';
  }

  const now = Date.now();
  const id = `account_existing_${safeKey(packageName)}_${now}`;
  const title = `Welcome to ${appName}`;
  const text = `You just created an account on ${appName}`;
  const noteRef = rtdb.ref('notifications/' + uid + '/' + id);

  let delivered = 0;
  try {
    await noteRef.set({
      type: 'signup',
      title,
      body: text,
      appName,
      iconUrl,
      packageName,
      versionName: '',
      whatsNew: '',
      createdAt: now,
      read: false
    });

    const tokenSnap = await rtdb.ref('tokens/' + uid).once('value');
    const tokens = Object.keys(tokenSnap.val() || {});

    if (tokens.length) {
      const response = await messaging.sendEachForMulticast({
        tokens,
        data: toStringData({
          type: 'signup',
          title,
          body: text,
          appName,
          iconUrl,
          packageName,
          uid,
          notificationId: id,
          createdAt: now
        }),
        android: { priority: 'high', ttl: 60 * 60 * 1000 }
      });
      delivered = response.successCount;

      const dead = [];
      response.responses.forEach((item, index) => {
        if (!item.success && DEAD_TOKEN_CODES.includes(item.error && item.error.code)) {
          dead.push(tokens[index]);
        }
      });
      await Promise.all(
        dead.map((token) => rtdb.ref('tokens/' + uid + '/' + token).remove().catch(() => {}))
      );
    }
  } catch (error) {
    await Promise.all([noteRef.remove().catch(() => {}), release(key)]);
    throw error;
  }

  return { status: 200, body: { ok: true, id, event: 'existing', delivered } };
}

async function handleAccount(uid, body) {
  if (body.event === 'existing') return handlePlatformAdded(uid, body);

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

  const noteRef = rtdb.ref('notifications/' + uid + '/' + id);
  const tokenRef = rtdb.ref('tokens/' + uid + '/' + fcmToken);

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
    tokenRef.set(now)
  ]);

  const [sent, saved] = await Promise.allSettled([sending, saving]);

  if (sent.status === 'rejected') {
    const cleanup = [noteRef.remove().catch(() => {}), release(key)];
    if (DEAD_TOKEN_CODES.includes(sent.reason && sent.reason.code)) {
      cleanup.push(tokenRef.remove().catch(() => {}));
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
    const type = forcedType || body.type || (body.packageName && !body.event ? 'update' : body.event ? 'account' : '');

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