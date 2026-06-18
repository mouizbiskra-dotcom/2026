// ============================================================
// تهيئة Firebase Admin SDK + Firestore
// ============================================================
const admin = require('firebase-admin');
const serviceAccount = require('./serviceAccountKey.json');

// تهيئة Firebase Admin SDK مرة واحدة فقط
if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
  });
}

// إنشاء مرجع قاعدة بيانات Firestore
const db = admin.firestore();

// تصدير db لاستخدامه في باقي الملفات
module.exports = db;
