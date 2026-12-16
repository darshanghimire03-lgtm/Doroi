module.exports = (req, res) => {
  res.status(200).json({
    ok: true,
    hasServiceAccount: Boolean(
      process.env.FIREBASE_SERVICE_ACCOUNT ||
      (process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY)
    ),
    time: Date.now()
  });
};