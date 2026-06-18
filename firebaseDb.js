// ============================================================
// Firebase Realtime Database integration for MYDOC
// ------------------------------------------------------------
// The whole application keeps its state in a single in-memory
// object and persists it as one JSON blob (exactly like the old
// data.json file). This module mirrors that behaviour against a
// Firebase Realtime Database node so the data survives restarts
// and redeploys (e.g. on Render where the filesystem is ephemeral).
//
// Configuration (environment variables):
//   FIREBASE_DB_URL            -> Realtime Database URL
//   FIREBASE_SERVICE_ACCOUNT   -> full service account JSON (string), OR
//   FIREBASE_SERVICE_ACCOUNT_PATH -> path to a service account .json file
//
// If none are set, the app silently falls back to local data.json.
// ============================================================

const fs = require('fs');
const path = require('path');

let admin = null;
let dbRef = null;
let enabled = false;

const DB_NODE = process.env.FIREBASE_DB_NODE || 'mydoc/data';

function loadServiceAccount() {
  const inline = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (inline && inline.trim()) {
    return JSON.parse(inline);
  }
  const filePath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
  if (filePath) {
    const abs = path.isAbsolute(filePath) ? filePath : path.join(__dirname, filePath);
    if (fs.existsSync(abs)) {
      return JSON.parse(fs.readFileSync(abs, 'utf8'));
    }
  }
  // Default convenience location (kept out of git via .gitignore)
  const defaultPath = path.join(__dirname, 'serviceAccountKey.json');
  if (fs.existsSync(defaultPath)) {
    return JSON.parse(fs.readFileSync(defaultPath, 'utf8'));
  }
  return null;
}

function initFirebase() {
  const dbUrl = process.env.FIREBASE_DB_URL;
  if (!dbUrl) {
    return false;
  }
  let serviceAccount;
  try {
    serviceAccount = loadServiceAccount();
  } catch (e) {
    console.error('❌ تعذّر قراءة مفتاح حساب الخدمة (Service Account):', e.message);
    return false;
  }
  if (!serviceAccount) {
    return false;
  }
  try {
    admin = require('firebase-admin');
    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        databaseURL: dbUrl
      });
    }
    dbRef = admin.database().ref(DB_NODE);
    enabled = true;
    return true;
  } catch (e) {
    console.error('❌ فشل تهيئة Firebase:', e.message);
    enabled = false;
    return false;
  }
}

async function loadFromFirebase() {
  if (!enabled || !dbRef) return null;
  const snap = await dbRef.once('value');
  const val = snap.val();
  if (val == null) return null;
  // Stored as a JSON string blob to perfectly preserve arrays / empty
  // structures (Realtime DB drops empty arrays and null fields otherwise).
  if (typeof val === 'string') {
    try { return JSON.parse(val); } catch { return null; }
  }
  // Backward compatibility: if a raw object was stored, use it as-is.
  return val;
}

async function saveToFirebase(db) {
  if (!enabled || !dbRef) return;
  await dbRef.set(JSON.stringify(db));
}

function isFirebaseEnabled() {
  return enabled;
}

module.exports = { initFirebase, loadFromFirebase, saveToFirebase, isFirebaseEnabled };
