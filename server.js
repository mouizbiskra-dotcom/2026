try { require('dotenv').config(); } catch (e) { /* dotenv optional */ }
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const nodemailer = require('nodemailer');
const { initFirebase, loadFromFirebase, saveToFirebase, isFirebaseEnabled } = require('./firebaseDb');

const app = express();
const PORT = process.env.PORT || 3000;
const dbPath = path.join(__dirname, 'data.json');

const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
const chatUploadsDir = path.join(uploadsDir, 'chat');
if (!fs.existsSync(chatUploadsDir)) fs.mkdirSync(chatUploadsDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname)
});
const chatStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, chatUploadsDir),
  filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname)
});
const upload = multer({ storage });
const chatUpload = multer({ storage: chatStorage, limits: { fileSize: 15 * 1024 * 1024 } });

// Email transporter (uses Ethereal for dev, configure for production)
let emailTransporter = null;
try {
  emailTransporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.ethereal.email',
    port: parseInt(process.env.SMTP_PORT || '587'),
    auth: {
      user: process.env.SMTP_USER || '',
      pass: process.env.SMTP_PASS || ''
    }
  });
} catch (e) { console.log('Email transport not configured, notifications will be in-app only.'); }

async function sendEmailNotification(to, subject, html) {
  if (!emailTransporter) return false;
  try {
    await emailTransporter.sendMail({ from: '"MYDOC" <noreply@mydoc.com>', to, subject, html });
    return true;
  } catch (e) { return false; }
}

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(uploadsDir));

const DEFAULT_DB = {
  admin: [{ id: 1, email: 'admin@mydoc.com', password: 'admin123', name: 'مدير النظام', role: 'super_admin', createdAt: new Date().toISOString() }],
  doctors: [], patients: [], clinics: [], appointments: [], messages: [],
  activityLog: [], complaints: [], loginAttempts: [],
  content: { privacy: '', terms: '' },
  staticContent: {
    contact: { email: 'Mydoc-con@gmail.com', phone: '+213-56-14-33-20', hours: 'من 08:00 إلى 18:00' },
    faq: [
      { q: 'كيف أحجز موعداً؟', a: 'اختر الطبيب ثم اختر التاريخ والوقت المناسب واضغط "تأكيد الحجز".' },
      { q: 'كيف ألغي موعداً؟', a: 'من صفحة مواعيدي اضغط على الموعد ثم "إلغاء".' },
      { q: 'هل يمكن تغيير الموعد؟', a: 'نعم، حسب توفر المواعيد لدى الطبيب.' }
    ],
    privacy: 'يلتزم تطبيق MYDOC بحماية بيانات المستخدمين وعدم مشاركة المعلومات الطبية أو الشخصية مع أي طرف ثالث إلا وفقاً للقانون أو بعد موافقة المستخدم.',
    terms: 'باستخدام تطبيق MYDOC فإنك توافق على استخدام التطبيق لأغراض حجز المواعيد الطبية فقط، وتتحمل مسؤولية صحة المعلومات التي تقوم بإدخالها.'
  },
  doctorChats: [],
  patientCanReply: {},
  notifications: [],
  sessions: [],
  counters: { admin: 1, doctors: 0, patients: 0, clinics: 0, appointments: 0, messages: 0, complaints: 0, activityLog: 0, doctorChats: 0, notifications: 0 }
};

function deepMerge(target, defaults) {
  for (const key in defaults) {
    if (!(key in target)) {
      target[key] = JSON.parse(JSON.stringify(defaults[key]));
    } else if (typeof defaults[key] === 'object' && defaults[key] !== null && !Array.isArray(defaults[key])) {
      target[key] = deepMerge(target[key] || {}, defaults[key]);
    }
  }
  return target;
}

// Normalize a raw DB object: merge with defaults and backfill missing fields.
function normalizeDB(existing) {
  const merged = deepMerge(existing, JSON.parse(JSON.stringify(DEFAULT_DB)));
  if (merged.patients) merged.patients.forEach(p => { if (p.attendancePoints === undefined) p.attendancePoints = 3; if (p.bookingBlockedUntil === undefined) p.bookingBlockedUntil = null; if (p.emailVerified === undefined) p.emailVerified = true; });
  if (merged.doctors) merged.doctors.forEach(d => { if (!d.serialNumber) d.serialNumber = 'MD-' + String(d.id).padStart(4, '0'); if (d.emailVerified === undefined) d.emailVerified = true; if (d.isOnline === undefined) d.isOnline = false; if (d.clinic_id === undefined) d.clinic_id = null; });
  if (!merged.patientCanReply) merged.patientCanReply = {};
  return merged;
}

// Load the DB from the local data.json file (fallback storage).
function initDB() {
  if (fs.existsSync(dbPath)) {
    let raw = fs.readFileSync(dbPath, 'utf8');
    if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
    const merged = normalizeDB(JSON.parse(raw));
    saveDB(merged);
    return merged;
  }
  const fresh = JSON.parse(JSON.stringify(DEFAULT_DB));
  saveDB(fresh);
  return fresh;
}

function saveDB(db) {
  const tmp = dbPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, dbPath);
}

let db = JSON.parse(JSON.stringify(DEFAULT_DB)); // placeholder until startup() loads real data

// Persist current state: always to the local file (fast cache) and,
// if configured, to Firebase (debounced so rapid mutations batch together).
let fbSaveTimer = null;
function save() {
  try { saveDB(db); } catch (e) { console.error('❌ خطأ في الحفظ المحلي:', e.message); }
  if (isFirebaseEnabled()) {
    if (fbSaveTimer) clearTimeout(fbSaveTimer);
    fbSaveTimer = setTimeout(() => {
      saveToFirebase(db).catch(e => console.error('❌ خطأ في الحفظ على Firebase:', e.message));
    }, 400);
  }
}

function createSession(userType, userId) {
  const token = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  const existing = db.sessions.findIndex(s => s.userType === userType && s.userId === userId);
  if (existing !== -1) db.sessions.splice(existing, 1);
  db.sessions.push({ token, userType, userId, expiresAt, createdAt: new Date().toISOString() });
  save();
  return token;
}

function logActivity(action, adminName, details) {
  db.counters.activityLog++;
  db.activityLog.push({ id: db.counters.activityLog, action, admin: adminName, details, ip: '', createdAt: new Date().toISOString() });
  if (db.activityLog.length > 500) db.activityLog = db.activityLog.slice(-500);
  save();
}

function adminAuth(req, res, next) {
  const email = req.headers['x-admin-email'];
  const admin = db.admin.find(a => a.email === email);
  if (!admin) return res.status(401).json({ success: false, message: 'غير مصرح' });
  req.admin = admin;
  next();
}

// ============ AUTH ============

function isValidEmail(email) {
  return /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(email) && email.length <= 254;
}

app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ success: false, message: 'يرجى إدخال البريد الإلكتروني وكلمة المرور' });
  if (!isValidEmail(email)) return res.status(400).json({ success: false, message: 'يرجى إدخال بريد إلكتروني صحيح' });
  db.loginAttempts.push({ email, time: new Date().toISOString(), success: false });
  if (db.loginAttempts.length > 200) db.loginAttempts = db.loginAttempts.slice(-200);
  const admin = db.admin.find(a => a.email === email && a.password === password);
  if (admin) {
    db.loginAttempts[db.loginAttempts.length - 1].success = true;
    const token = createSession('admin', admin.id);
    save();
    return res.json({ success: true, role: 'admin', token, user: { id: admin.id, name: admin.name, email: admin.email, role: admin.role || 'admin' } });
  }
  const clinic = db.clinics.find(c => c.email === email && c.password === password);
  if (clinic) {
    if (clinic.status === 'disabled') return res.status(403).json({ success: false, role: 'clinic', message: 'حساب العيادة معطل مؤقتاً. يرجى التواصل مع الإدارة' });
    db.loginAttempts[db.loginAttempts.length - 1].success = true;
    const token = createSession('clinic', clinic.id);
    save();
    return res.json({ success: true, role: 'clinic', token, user: publicClinic(clinic) });
  }
  const doctor = db.doctors.find(d => d.email === email && d.password === password);
  if (doctor) {
    if (doctor.status === 'pending') return res.status(403).json({ success: false, role: 'doctor', message: 'حسابك قيد المراجعة من قبل الإدارة', name: doctor.name, status: doctor.status });
    if (doctor.status === 'rejected') return res.status(403).json({ success: false, role: 'doctor', message: 'تم رفض حسابك', name: doctor.name, status: doctor.status });
    if (doctor.status === 'disabled') return res.status(403).json({ success: false, role: 'doctor', message: 'حسابك معطل مؤقتاً. يرجى التواصل مع الإدارة', name: doctor.name });
    db.loginAttempts[db.loginAttempts.length - 1].success = true;
    doctor.lastActive = new Date().toISOString();
    const token = createSession('doctor', doctor.id);
    save();
    return res.json({ success: true, role: 'doctor', token, user: { id: doctor.id, serialNumber: doctor.serialNumber, name: doctor.name, email: doctor.email, specialization: doctor.specialization, city: doctor.city, phone: doctor.phone } });
  }
  const patient = db.patients.find(p => p.email === email && p.password === password);
  if (patient) {
    if (patient.status === 'disabled') return res.status(403).json({ success: false, role: 'patient', message: 'حسابك معطل مؤقتاً' });
    db.loginAttempts[db.loginAttempts.length - 1].success = true;
    const token = createSession('patient', patient.id);
    save();
    return res.json({ success: true, role: 'patient', token, user: { id: patient.id, name: patient.name, email: patient.email, phone: patient.phone, attendancePoints: patient.attendancePoints, bookingBlockedUntil: patient.bookingBlockedUntil } });
  }
  return res.status(401).json({ success: false, message: 'بيانات الدخول غير صحيحة' });
});

app.post('/api/auth/validate', (req, res) => {
  const { token } = req.body;
  if (!token) return res.json({ valid: false, message: 'لا يوجد رمز جلسة' });
  const session = db.sessions.find(s => s.token === token);
  if (!session) return res.json({ valid: false, message: 'الجلسة غير صالحة' });
  if (new Date(session.expiresAt) < new Date()) {
    db.sessions = db.sessions.filter(s => s.token !== token);
    save();
    return res.json({ valid: false, message: 'انتهت صلاحية الجلسة' });
  }
  let user = null;
  if (session.userType === 'admin') {
    user = db.admin.find(a => a.id === session.userId);
  } else if (session.userType === 'doctor') {
    user = db.doctors.find(d => d.id === session.userId);
    if (user && user.status !== 'approved') return res.json({ valid: false, message: 'الحساب غير نشط' });
  } else if (session.userType === 'patient') {
    user = db.patients.find(p => p.id === session.userId);
    if (user && user.status === 'disabled') return res.json({ valid: false, message: 'الحساب معطل' });
  } else if (session.userType === 'clinic') {
    user = db.clinics.find(c => c.id === session.userId);
    if (user && user.status === 'disabled') return res.json({ valid: false, message: 'حساب العيادة معطل' });
  }
  if (!user) return res.json({ valid: false, message: 'المستخدم غير موجود' });
  const safeUser = { id: user.id, name: user.name, email: user.email };
  if (session.userType === 'doctor') {
    safeUser.serialNumber = user.serialNumber;
    safeUser.specialization = user.specialization;
    safeUser.city = user.city;
    safeUser.phone = user.phone;
  }
  if (session.userType === 'patient') {
    safeUser.phone = user.phone;
    safeUser.attendancePoints = user.attendancePoints;
    safeUser.bookingBlockedUntil = user.bookingBlockedUntil;
  }
  if (session.userType === 'admin') {
    safeUser.role = user.role || 'admin';
  }
  if (session.userType === 'clinic') {
    safeUser.location = user.location;
    safeUser.phone = user.phone;
  }
  res.json({ valid: true, role: session.userType, user: safeUser });
});

app.post('/api/auth/logout', (req, res) => {
  const { token } = req.body;
  if (token) {
    db.sessions = db.sessions.filter(s => s.token !== token);
    save();
  }
  res.json({ success: true });
});

app.post('/api/auth/register/patient', async (req, res) => {
  const { name, email, password, phone } = req.body;
  if (!isValidEmail(email)) return res.status(400).json({ success: false, message: 'يرجى إدخال بريد إلكتروني صحيح' });
  if (db.patients.find(p => p.email === email)) return res.status(409).json({ success: false, message: 'البريد مستخدم بالفعل' });
  if (!name || !password) return res.status(400).json({ success: false, message: 'يرجى ملء جميع الحقول المطلوبة' });
  db.counters.patients++;
  const patient = { id: db.counters.patients, name, email, password, phone: phone || '', status: 'active', attendancePoints: 3, bookingBlockedUntil: null, createdAt: new Date().toISOString() };
  db.patients.push(patient);
  const token = createSession('patient', patient.id);
  save();
  res.json({ success: true, message: 'تم التسجيل بنجاح', role: 'patient', token, user: { id: patient.id, name: patient.name, email: patient.email, phone: patient.phone, attendancePoints: patient.attendancePoints, bookingBlockedUntil: patient.bookingBlockedUntil } });
});

app.post('/api/auth/register/doctor', upload.single('document'), async (req, res) => {
  const { name, email, password, specialization, phone, clinicInfo, city, workHours, description } = req.body;
  if (!isValidEmail(email)) return res.status(400).json({ success: false, message: 'يرجى إدخال بريد إلكتروني صحيح' });
  if (db.doctors.find(d => d.email === email)) return res.status(409).json({ success: false, message: 'البريد مستخدم بالفعل' });
  if (!name || !password || !specialization) return res.status(400).json({ success: false, message: 'يرجى ملء جميع الحقول المطلوبة' });
  db.counters.doctors++;
  const doctor = {
    id: db.counters.doctors, serialNumber: 'MD-' + String(db.counters.doctors).padStart(4, '0'),
    name, email, password, specialization, phone: phone || '',
    clinicInfo: clinicInfo || '', city: city || '', workHours: '',
    description: description || '', image: '', rating: 0, ratingCount: 0,
    certificate: req.file ? req.file.filename : '', status: 'pending', disableReason: '',
    isOnline: false, lastActive: null, createdAt: new Date().toISOString()
  };
  db.doctors.push(doctor); save();
  res.json({ success: true, message: 'تم التسجيل. حسابك قيد المراجعة من قبل الإدارة.', id: doctor.id, role: 'doctor', name: doctor.name, status: 'pending' });
});

// ============ CLINICS ============
function publicClinic(c) {
  return { id: c.id, name: c.name, email: c.email, location: c.location || '', phone: c.phone || '' };
}
function publicDoctorForClinic(d) {
  return {
    id: d.id, serialNumber: d.serialNumber, name: d.name, specialization: d.specialization,
    email: d.email, phone: d.phone || '', city: d.city || '', image: d.image || '',
    rating: d.rating || 0, ratingCount: d.ratingCount || 0, status: d.status,
    isOnline: d.isOnline || false, clinic_id: d.clinic_id || null
  };
}
function emailTakenAnywhere(email) {
  return db.admin.some(a => a.email === email) || db.clinics.some(c => c.email === email) ||
    db.doctors.some(d => d.email === email) || db.patients.some(p => p.email === email);
}

app.post('/api/auth/register/clinic', (req, res) => {
  const { name, location, phone, email, password } = req.body;
  if (!isValidEmail(email)) return res.status(400).json({ success: false, message: 'يرجى إدخال بريد إلكتروني صحيح' });
  if (!name || !password) return res.status(400).json({ success: false, message: 'يرجى ملء جميع الحقول المطلوبة' });
  if (emailTakenAnywhere(email)) return res.status(409).json({ success: false, message: 'البريد مستخدم بالفعل' });
  db.counters.clinics = (db.counters.clinics || 0) + 1;
  const clinic = {
    id: db.counters.clinics, name, location: location || '', phone: phone || '',
    email, password, status: 'active', createdAt: new Date().toISOString()
  };
  db.clinics.push(clinic);
  const token = createSession('clinic', clinic.id);
  save();
  res.json({ success: true, message: 'تم تسجيل العيادة بنجاح', role: 'clinic', token, user: publicClinic(clinic) });
});

// Clinic profile (with doctor count)
app.get('/api/clinic/:id', (req, res) => {
  const c = db.clinics.find(c => c.id === parseInt(req.params.id));
  if (!c) return res.status(404).json({ success: false, message: 'العيادة غير موجودة' });
  const doctorCount = db.doctors.filter(d => d.clinic_id === c.id).length;
  res.json({ success: true, clinic: { ...publicClinic(c), doctorCount } });
});

// List doctors linked to a clinic
app.get('/api/clinic/:id/doctors', (req, res) => {
  const cid = parseInt(req.params.id);
  const list = db.doctors.filter(d => d.clinic_id === cid).map(publicDoctorForClinic);
  res.json({ success: true, doctors: list });
});

// Create a brand-new doctor directly under a clinic.
// Behaves exactly like a normal doctor registration: the account is created
// with status "pending" and must be approved by the platform admin.
app.post('/api/clinic/:id/doctors/create', upload.single('document'), (req, res) => {
  const cid = parseInt(req.params.id);
  const clinic = db.clinics.find(c => c.id === cid);
  if (!clinic) return res.status(404).json({ success: false, message: 'العيادة غير موجودة' });
  const { name, email, password, specialization, phone, city, clinicInfo, description } = req.body;
  if (!isValidEmail(email)) return res.status(400).json({ success: false, message: 'يرجى إدخال بريد إلكتروني صحيح' });
  if (!name || !password || !specialization) return res.status(400).json({ success: false, message: 'يرجى ملء جميع الحقول المطلوبة' });
  if (emailTakenAnywhere(email)) return res.status(409).json({ success: false, message: 'البريد مستخدم بالفعل' });
  db.counters.doctors++;
  const doctor = {
    id: db.counters.doctors, serialNumber: 'MD-' + String(db.counters.doctors).padStart(4, '0'),
    name, email, password, specialization, phone: phone || '',
    clinicInfo: clinicInfo || clinic.name || '', city: city || clinic.location || '', workHours: '',
    description: description || '', image: '', rating: 0, ratingCount: 0,
    certificate: req.file ? req.file.filename : '', status: 'pending', disableReason: '',
    isOnline: false, lastActive: null, emailVerified: true,
    clinic_id: cid, createdAt: new Date().toISOString()
  };
  db.doctors.push(doctor);
  save();
  res.json({ success: true, message: 'تم إنشاء الطبيب. الحساب قيد المراجعة من قبل الإدارة.', doctor: publicDoctorForClinic(doctor) });
});

// Remove (unlink) a doctor from a clinic without deleting the account
app.post('/api/clinic/:id/doctors/remove', (req, res) => {
  const cid = parseInt(req.params.id);
  const d = db.doctors.find(x => x.id === parseInt(req.body.doctor_id) && x.clinic_id === cid);
  if (!d) return res.status(404).json({ success: false, message: 'الطبيب غير مرتبط بهذه العيادة' });
  d.clinic_id = null;
  save();
  res.json({ success: true, message: 'تمت إزالة الطبيب من العيادة' });
});

// ============ PATIENT PROFILE ============
app.put('/api/patient/update', (req, res) => {
  const { id, name, email, phone } = req.body;
  const p = db.patients.find(p => p.id === id);
  if (!p) return res.status(404).json({ success: false, message: 'المريض غير موجود' });
  if (name) p.name = name;
  if (email) { const dup = db.patients.find(x => x.email === email && x.id !== id); if (dup) return res.status(409).json({ success: false, message: 'البريد مستخدم' }); p.email = email; }
  if (phone !== undefined) p.phone = phone;
  save();
  res.json({ success: true, message: 'تم التحديث', user: { id: p.id, name: p.name, email: p.email, phone: p.phone } });
});

app.put('/api/patient/password', (req, res) => {
  const { id, currentPassword, newPassword } = req.body;
  const p = db.patients.find(p => p.id === id);
  if (!p) return res.status(404).json({ success: false, message: 'المريض غير موجود' });
  if (p.password !== currentPassword) return res.status(403).json({ success: false, message: 'كلمة المرور الحالية غير صحيحة' });
  p.password = newPassword; save();
  res.json({ success: true, message: 'تم تغيير كلمة المرور' });
});

// Doctor profile update
app.put('/api/doctor/profile', upload.single('photo'), (req, res) => {
  const d = db.doctors.find(d => d.id === parseInt(req.body.id));
  if (!d) return res.status(404).json({ success: false, message: 'الطبيب غير موجود' });
  const fields = ['name','specialization','phone','city','clinicInfo','workHours','description','consultationFee','availableSlots','lat','lng'];
  fields.forEach(f => { if (req.body[f] !== undefined) d[f] = req.body[f]; });
  if (req.body.email) {
    const dup = db.doctors.find(x => x.email === req.body.email && x.id !== parseInt(req.body.id));
    if (dup) return res.status(409).json({ success: false, message: 'البريد مستخدم' });
    d.email = req.body.email;
  }
  if (req.file) d.image = req.file.filename;
  save();
  logActivity(`تحديث الملف الشخصي للطبيب ${d.name}`, req.body.adminName || 'الطبيب', '');
  res.json({ success: true, message: 'تم تحديث الملف الشخصي', doctor: {
    id: d.id, serialNumber: d.serialNumber, name: d.name, email: d.email, specialization: d.specialization, phone: d.phone,
    city: d.city, clinicInfo: d.clinicInfo, workHours: d.workHours, description: d.description,
    image: d.image, rating: d.rating, ratingCount: d.ratingCount, consultationFee: d.consultationFee,
    availableSlots: d.availableSlots, status: d.status, lat: d.lat, lng: d.lng
  }});
});

// Doctor get own profile
app.get('/api/doctor/:id/profile', (req, res) => {
  const d = db.doctors.find(d => d.id === parseInt(req.params.id));
  if (!d) return res.status(404).json({ success: false, message: 'الطبيب غير موجود' });
  res.json({ id: d.id, serialNumber: d.serialNumber, name: d.name, email: d.email, specialization: d.specialization,
    phone: d.phone, city: d.city, clinicInfo: d.clinicInfo, workHours: d.workHours,
    description: d.description, image: d.image, consultationFee: d.consultationFee,
    availableSlots: getEffectiveAvailableSlots(d), rating: d.rating, ratingCount: d.ratingCount, status: d.status,
    lat: d.lat, lng: d.lng, isOnline: d.isOnline || false });
});

// Doctor toggle online status
app.post('/api/doctor/toggle-online', (req, res) => {
  const { id } = req.body;
  const d = db.doctors.find(doc => doc.id === parseInt(id));
  if (!d) return res.status(404).json({ success: false, message: 'الطبيب غير موجود' });
  d.isOnline = !d.isOnline;
  d.lastActive = new Date().toISOString();
  save();
  res.json({ success: true, isOnline: d.isOnline });
});

// ============ DOCTORS (public) ============
app.get('/api/doctors', (req, res) => {
  const { search } = req.query;
  let doctors = db.doctors.filter(d => d.status === 'approved').map(d => ({
    id: d.id, serialNumber: d.serialNumber, name: d.name, specialization: d.specialization, phone: d.phone,
    clinicInfo: d.clinicInfo, city: d.city, workHours: d.workHours,
    description: d.description, image: d.image, rating: d.rating, ratingCount: d.ratingCount,
    consultationFee: d.consultationFee, availableSlots: getEffectiveAvailableSlots(d), lat: d.lat, lng: d.lng,
    lastActive: d.lastActive || null, isOnline: d.isOnline || false
  }));
  if (search) {
    const s = search.toLowerCase();
    doctors = doctors.filter(d =>
      d.name.toLowerCase().includes(s) || d.specialization.toLowerCase().includes(s) ||
      (d.city && d.city.toLowerCase().includes(s)) || (d.clinicInfo && d.clinicInfo.toLowerCase().includes(s))
    );
  }
  res.json(doctors);
});

app.get('/api/doctors/:id', (req, res) => {
  const d = db.doctors.find(d => d.id === parseInt(req.params.id) && d.status === 'approved');
  if (!d) return res.status(404).json({ success: false });
  res.json({ id: d.id, serialNumber: d.serialNumber, name: d.name, specialization: d.specialization, phone: d.phone, clinicInfo: d.clinicInfo, city: d.city, workHours: d.workHours, description: d.description, image: d.image, rating: d.rating, ratingCount: d.ratingCount, consultationFee: d.consultationFee, availableSlots: getEffectiveAvailableSlots(d), lat: d.lat, lng: d.lng });
});
app.post('/api/doctors/:id/rate', (req, res) => {
  const d = db.doctors.find(d => d.id === parseInt(req.params.id));
  if (!d) return res.status(404).json({ success: false, message: 'الطبيب غير موجود' });
  const { rating } = req.body;
  if (!rating || rating < 1 || rating > 5) return res.status(400).json({ success: false, message: 'التقييم يجب أن يكون بين 1 و 5' });
  const oldTotal = parseFloat(d.rating || 0) * parseInt(d.ratingCount || 0);
  d.ratingCount = (d.ratingCount || 0) + 1;
  d.rating = ((oldTotal + rating) / d.ratingCount).toFixed(1);
  save();
  res.json({ success: true, rating: d.rating, ratingCount: d.ratingCount });
});

// ============ SLOT / BOOKING HELPERS ============
function isActiveAppointment(a) {
  return a.status !== 'cancelled' && a.status !== 'rejected';
}

function isSlotBooked(doctorId, date, time, excludeApptId) {
  const did = parseInt(doctorId);
  return db.appointments.some(a =>
    a.doctor_id === did &&
    a.date === date &&
    a.time === time &&
    isActiveAppointment(a) &&
    (excludeApptId == null || a.id !== parseInt(excludeApptId))
  );
}

function removeDoctorSlot(d, date, time) {
  if (!d || !d.availableSlots) return;
  const idx = d.availableSlots.findIndex(s => s.date === date && s.time === time);
  if (idx !== -1) d.availableSlots.splice(idx, 1);
}

function addDoctorSlotIfFree(d, date, time) {
  if (!d) return;
  if (isSlotBooked(d.id, date, time)) return;
  if (!d.availableSlots) d.availableSlots = [];
  const exists = d.availableSlots.find(s => s.date === date && s.time === time);
  if (!exists) d.availableSlots.push({ date, time });
}

function isSlotPast(date, time) {
  if (!date) return false;
  const dt = new Date(`${date}T${(time || '00:00')}:00`);
  if (isNaN(dt.getTime())) return false;
  return dt.getTime() < Date.now();
}

function getEffectiveAvailableSlots(d) {
  const raw = d.availableSlots || [];
  return raw.filter(s => !isSlotBooked(d.id, s.date, s.time) && !isSlotPast(s.date, s.time));
}

function syncDoctorAvailableSlots(d) {
  if (!d.availableSlots) d.availableSlots = [];
  d.availableSlots = getEffectiveAvailableSlots(d);
  return d.availableSlots;
}

// Automatically remove expired (past) available slots for all doctors
function cleanupPastSlots() {
  let changed = false;
  (db.doctors || []).forEach(d => {
    if (!Array.isArray(d.availableSlots) || d.availableSlots.length === 0) return;
    const before = d.availableSlots.length;
    d.availableSlots = d.availableSlots.filter(s => !isSlotPast(s.date, s.time));
    if (d.availableSlots.length !== before) changed = true;
  });
  if (changed) save();
  return changed;
}

// ============ DOCTOR MANUAL APPOINTMENT ============
app.post('/api/doctor/appointment/manual', (req, res) => {
  const { doctor_id, patient_name, patient_phone, date, time, notes } = req.body;
  if (!doctor_id || !patient_name || !date || !time) {
    return res.status(400).json({ success: false, message: 'يرجى إدخال اسم المريض والتاريخ والوقت' });
  }
  const d = db.doctors.find(d => d.id === parseInt(doctor_id));
  if (!d) return res.status(404).json({ success: false, message: 'الطبيب غير موجود' });
  if (isSlotBooked(doctor_id, date, time)) {
    return res.status(409).json({ success: false, message: 'هذا الموعد محجوز بالفعل' });
  }
  const slotIdx = (d.availableSlots || []).findIndex(s => s.date === date && s.time === time);
  if (slotIdx === -1) {
    return res.status(400).json({ success: false, message: 'هذا الموعد غير متاح في جدول الحجز الإلكتروني' });
  }
  removeDoctorSlot(d, date, time);
  db.counters.appointments++;
  const a = {
    id: db.counters.appointments,
    patient_id: 0,
    patient_name_custom: patient_name,
    patient_phone_custom: patient_phone || '',
    doctor_id: parseInt(doctor_id),
    date, time, notes: notes || '',
    status: 'confirmed',
    isManual: true,
    createdAt: new Date().toISOString()
  };
  db.appointments.push(a);
  save();
  res.json({ success: true, message: 'تم إضافة الموعد يدوياً', appointment: a });
});

// ============ DOCTOR AVAILABILITY (SMART) ============
function generateSlots(schedule) {
  if (!schedule.startTime || !schedule.endTime || !schedule.duration || !schedule.targetDate) return [];
  const slots = [];
  const dateStr = schedule.targetDate;
  const startParts = schedule.startTime.split(':').map(Number);
  const endParts = schedule.endTime.split(':').map(Number);
  let startMin = startParts[0] * 60 + startParts[1];
  const endMin = endParts[0] * 60 + endParts[1];
  const dur = parseInt(schedule.duration);
  const gap = parseInt(schedule.gap) || 0;
  const step = dur + gap;
  // Break
  let breakStartMin = -1, breakEndMin = -1;
  if (schedule.breakStart && schedule.breakEnd) {
    const bs = schedule.breakStart.split(':').map(Number);
    const be = schedule.breakEnd.split(':').map(Number);
    breakStartMin = bs[0] * 60 + bs[1];
    breakEndMin = be[0] * 60 + be[1];
  }
  while (startMin + dur <= endMin) {
    // Skip break
    if (startMin >= breakStartMin && startMin < breakEndMin) {
      startMin = breakEndMin;
      continue;
    }
    const h = String(Math.floor(startMin / 60)).padStart(2, '0');
    const m = String(startMin % 60).padStart(2, '0');
    slots.push({ date: dateStr, time: h + ':' + m });
    startMin += step;
  }
  return slots;
}

// Get schedule config
app.get('/api/doctor/:id/schedule', (req, res) => {
  const d = db.doctors.find(d => d.id === parseInt(req.params.id));
  if (!d) return res.status(404).json({ success: false, message: 'الطبيب غير موجود' });
  const s = d.schedule || {};
  res.json({
    success: true,
    schedule: {
      startTime: s.startTime || '08:00',
      endTime: s.endTime || '17:00',
      duration: s.duration || 30,
      targetDate: s.targetDate || '',
      breakStart: s.breakStart || '',
      breakEnd: s.breakEnd || '',
      gap: s.gap || 0
    }
  });
});

// Save schedule config & regenerate slots
app.post('/api/doctor/schedule', (req, res) => {
  const { doctor_id, startTime, endTime, duration, gap, targetDate, breakStart, breakEnd } = req.body;
  const d = db.doctors.find(d => d.id === parseInt(doctor_id));
  if (!d) return res.status(404).json({ success: false, message: 'الطبيب غير موجود' });
  d.schedule = { startTime, endTime, duration: parseInt(duration), gap: parseInt(gap) || 0, targetDate, breakStart: breakStart || '', breakEnd: breakEnd || '' };
  // Get existing bookings to preserve them
  const bookedAppts = db.appointments.filter(a => a.doctor_id === parseInt(doctor_id) && a.status !== 'cancelled' && a.status !== 'rejected');
  const bookedSlots = bookedAppts.map(a => a.date + '_' + a.time);
  // Generate new slots
  let newSlots = generateSlots(d.schedule);
  // Remove any slots that are already booked
  newSlots = newSlots.filter(s => !bookedSlots.includes(s.date + '_' + s.time));
  // Keep slots for other dates; replace only the target date
  const otherDateSlots = (d.availableSlots || []).filter(s => s.date !== targetDate && !isSlotBooked(d.id, s.date, s.time));
  d.availableSlots = [...otherDateSlots, ...newSlots];
  save();
  res.json({ success: true, message: 'تم حفظ جدول العمل وتوليد المواعيد', slotsCount: newSlots.length });
});

// Get available slots
app.get('/api/doctor/:id/availability', (req, res) => {
  const d = db.doctors.find(d => d.id === parseInt(req.params.id));
  if (!d) return res.status(404).json({ success: false, message: 'الطبيب غير موجود' });
  const slots = syncDoctorAvailableSlots(d);
  save();
  res.json({ success: true, slots, schedule: d.schedule || {} });
});

// Add single slot manually (backward compat)
app.post('/api/doctor/availability', (req, res) => {
  const { doctor_id, slots } = req.body;
  const d = db.doctors.find(d => d.id === parseInt(doctor_id));
  if (!d) return res.status(404).json({ success: false, message: 'الطبيب غير موجود' });
  if (!d.availableSlots) d.availableSlots = [];
  slots.forEach(slot => {
    if (isSlotBooked(doctor_id, slot.date, slot.time)) return;
    const exists = d.availableSlots.find(s => s.date === slot.date && s.time === slot.time);
    if (!exists) d.availableSlots.push({ date: slot.date, time: slot.time });
  });
  save();
  res.json({ success: true, message: 'تم إضافة المواعيد المتاحة', slots: getEffectiveAvailableSlots(d) });
});

app.delete('/api/doctor/availability', (req, res) => {
  const { doctor_id, slots } = req.body;
  const d = db.doctors.find(d => d.id === parseInt(doctor_id));
  if (!d) return res.status(404).json({ success: false, message: 'الطبيب غير موجود' });
  slots.forEach(slot => {
    d.availableSlots = (d.availableSlots || []).filter(s => !(s.date === slot.date && s.time === slot.time));
  });
  save();
  res.json({ success: true, message: 'تم حذف المواعيد', slots: d.availableSlots });
});

// Delete all available slots for a specific day
app.delete('/api/doctor/availability/day', (req, res) => {
  const { doctor_id, date } = req.body;
  const d = db.doctors.find(d => d.id === parseInt(doctor_id));
  if (!d) return res.status(404).json({ success: false, message: 'الطبيب غير موجود' });
  if (!date) return res.status(400).json({ success: false, message: 'التاريخ مطلوب' });
  const before = (d.availableSlots || []).length;
  d.availableSlots = (d.availableSlots || []).filter(s => s.date !== date);
  const removed = before - d.availableSlots.length;
  save();
  res.json({ success: true, message: `تم حذف ${removed} موعد`, removed, slots: getEffectiveAvailableSlots(d) });
});

// ============ NOTIFICATIONS ============
function createNotification(recipientRole, recipientId, title, message, type) {
  db.counters.notifications = (db.counters.notifications || 0) + 1;
  const notif = { id: db.counters.notifications, recipientRole, recipientId: parseInt(recipientId), title, message, type: type || 'info', read: false, createdAt: new Date().toISOString() };
  if (!db.notifications) db.notifications = [];
  db.notifications.push(notif);
  save();
  // Try email if recipient has email
  if (recipientRole === 'doctor') {
    const doc = db.doctors.find(d => d.id === parseInt(recipientId));
    if (doc) sendEmailNotification(doc.email, title, `<p>${message}</p><hr><p style="color:#888;font-size:12px;">MYDOC</p>`);
  } else if (recipientRole === 'patient') {
    const p = db.patients.find(p => p.id === parseInt(recipientId));
    if (p) sendEmailNotification(p.email, title, `<p>${message}</p><hr><p style="color:#888;font-size:12px;">MYDOC</p>`);
  }
  return notif;
}

// Admin sends notification to all users of a role
app.post('/api/admin/notifications', adminAuth, (req, res) => {
  const { targetRole, title, message } = req.body;
  if (!title || !message) return res.status(400).json({ success: false, message: 'العنوان والنص مطلوبان' });
  const sent = [];
  if (targetRole === 'all' || targetRole === 'doctors') {
    db.doctors.forEach(d => { sent.push(createNotification('doctor', d.id, title, message, 'admin')); });
  }
  if (targetRole === 'all' || targetRole === 'patients') {
    db.patients.forEach(p => { sent.push(createNotification('patient', p.id, title, message, 'admin')); });
  }
  logActivity('إرسال إشعار', req.admin.name, `إلى ${targetRole}: ${title}`);
  res.json({ success: true, message: `تم إرسال الإشعار إلى ${sent.length} مستخدم`, count: sent.length });
});

// Get notifications for a user
app.get('/api/notifications/:role/:userId', (req, res) => {
  const role = req.params.role;
  const userId = parseInt(req.params.userId);
  const result = (db.notifications || []).filter(n => n.recipientRole === role && n.recipientId === userId)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, 50);
  const unread = result.filter(n => !n.read).length;
  res.json({ success: true, notifications: result, unread });
});

// Mark notification as read
app.put('/api/notifications/:id/read', (req, res) => {
  const id = parseInt(req.params.id);
  const n = (db.notifications || []).find(n => n.id === id);
  if (!n) return res.status(404).json({ success: false, message: 'الإشعار غير موجود' });
  n.read = true;
  save();
  res.json({ success: true });
});

// Mark all notifications as read for a user
app.put('/api/notifications/:role/:userId/read-all', (req, res) => {
  const role = req.params.role;
  const userId = parseInt(req.params.userId);
  (db.notifications || []).forEach(n => { if (n.recipientRole === role && n.recipientId === userId) n.read = true; });
  save();
  res.json({ success: true });
});

// Admin get all recent notifications (for history view)
app.get('/api/admin/notifications', adminAuth, (req, res) => {
  const result = (db.notifications || []).slice().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 100);
  res.json({ success: true, notifications: result });
});

// ============ APPOINTMENTS ============
app.post('/api/appointments', (req, res) => {
  const { patient_id, doctor_id, date, time, notes } = req.body;
  const p = db.patients.find(p => p.id === parseInt(patient_id));
  if (!p) return res.status(404).json({ success: false, message: 'المريض غير موجود' });
  if (p.attendancePoints !== undefined && p.attendancePoints <= 0 && p.bookingBlockedUntil) {
    const blockedUntil = new Date(p.bookingBlockedUntil);
    if (blockedUntil > new Date()) return res.status(403).json({ success: false, message: 'تم حظر الحجز لمدة 7 أيام بسبب عدم الالتزام. تبقى ' + Math.ceil((blockedUntil - new Date()) / 86400000) + ' يوم' });
  }
  const d = db.doctors.find(d => d.id === parseInt(doctor_id));
  if (!d) return res.status(404).json({ success: false, message: 'الطبيب غير موجود' });
  if (d.status !== 'approved') return res.status(403).json({ success: false, message: 'الطبيب غير متاح للحجز حالياً' });
  if (!d.isOnline) return res.status(403).json({ success: false, message: 'الطبيب غير متاح حالياً لاستقبال الحجوزات' });
  if (isSlotBooked(doctor_id, date, time)) {
    syncDoctorAvailableSlots(d);
    save();
    return res.status(409).json({ success: false, message: 'هذا الموعد محجوز بالفعل' });
  }
  // Prevent duplicate booking by same patient
  const exactDuplicate = db.appointments.find(a => a.patient_id === parseInt(patient_id) && a.doctor_id === parseInt(doctor_id) && a.date === date && a.time === time && isActiveAppointment(a));
  if (exactDuplicate) return res.status(409).json({ success: false, message: 'لديك حجز بالفعل في هذا الموعد' });
  const slotIdx = (d.availableSlots || []).findIndex(s => s.date === date && s.time === time);
  if (slotIdx === -1) return res.status(400).json({ success: false, message: 'هذا الموعد غير متاح أو تم حجزه بالفعل' });
  removeDoctorSlot(d, date, time);
  db.counters.appointments++;
  const a = { id: db.counters.appointments, patient_id: parseInt(patient_id), doctor_id: parseInt(doctor_id), date, time, notes: notes || '', status: 'confirmed', createdAt: new Date().toISOString() };
  db.appointments.push(a);
  // Auto-notify doctor about new booking
  createNotification('doctor', doctor_id, 'حجز موعد جديد', `تم حجز موعد جديد من قبل المريض ${p.name} في ${date} الساعة ${time}`, 'booking');
  save();
  res.json({ success: true, message: 'تم تأكيد حجز الموعد بنجاح', id: a.id, appointment: { ...a, doctor_name: d.name } });
});

app.get('/api/appointments/patient/:id', (req, res) => {
  const pid = parseInt(req.params.id);
  const now = new Date();
  let changed = false;
  const seen = new Set();
  const result = db.appointments.filter(a => a.patient_id === pid).filter(a => {
    const key = `${a.patient_id}-${a.doctor_id}-${a.date}-${a.time}-${a.status}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map(a => {
    if ((a.status === 'confirmed' || a.status === 'pending') && a.date) {
      const apptDate = new Date(a.date + 'T' + (a.time || '23:59'));
      if (apptDate < now) {
        a.status = 'completed';
        changed = true;
      }
    }
    const doc = db.doctors.find(d => d.id === a.doctor_id);
    return { ...a, doctor_name: doc ? doc.name : '', specialization: doc ? doc.specialization : '', doctor_phone: doc ? doc.phone : '', doctor_city: doc ? doc.city : '', doctor_image: doc ? doc.image : '', consultationFee: doc ? doc.consultationFee : '' };
  }).sort((a, b) => (b.date||'').localeCompare(a.date||'') || (b.time||'').localeCompare(a.time||''));
  if (changed) save();
  res.json(result);
});

app.get('/api/appointments/doctor/:id', (req, res) => {
  const did = parseInt(req.params.id);
  const now = new Date();
  let changed = false;
  const result = db.appointments.filter(a => a.doctor_id === did).map(a => {
    if ((a.status === 'confirmed' || a.status === 'pending') && a.date) {
      const apptDate = new Date(a.date + 'T' + (a.time || '23:59'));
      if (apptDate < now) {
        a.status = 'completed';
        changed = true;
      }
    }
    const p = db.patients.find(p => p.id === a.patient_id);
    const patient_name = a.isManual ? a.patient_name_custom : (p ? p.name : '');
    const patient_phone = a.isManual ? a.patient_phone_custom : (p ? p.phone : '');
    return { ...a, patient_name, patient_phone, patient_email: p ? p.email : '' };
  }).sort((a, b) => (b.date||'').localeCompare(a.date||'') || (b.time||'').localeCompare(a.time||''));
  if (changed) save();
  res.json(result);
});

app.put('/api/appointments/:id/status', (req, res) => {
  const { status } = req.body;
  const a = db.appointments.find(a => a.id === parseInt(req.params.id));
  if (!a) return res.status(404).json({ success: false, message: 'الموعد غير موجود' });
  a.status = status;
  if (status === 'rejected' || status === 'cancelled') {
    const d = db.doctors.find(d => d.id === a.doctor_id);
    if (d) addDoctorSlotIfFree(d, a.date, a.time);
  }
  if (status === 'cancelled') {
    const p = db.patients.find(p => p.id === a.patient_id);
    const d = db.doctors.find(d => d.id === a.doctor_id);
    if (p) createNotification('patient', a.patient_id, 'إلغاء موعد', `تم إلغاء موعدك مع ${d ? d.name : 'الطبيب'} في ${a.date} الساعة ${a.time}`, 'cancellation');
    if (d) createNotification('doctor', a.doctor_id, 'إلغاء موعد', `تم إلغاء موعد المريض ${p ? p.name : ''} في ${a.date} الساعة ${a.time}`, 'cancellation');
  }
  if (status === 'confirmed') {
    const p = db.patients.find(p => p.id === a.patient_id);
    const d = db.doctors.find(d => d.id === a.doctor_id);
    if (p) createNotification('patient', a.patient_id, 'تأكيد موعد', `تم تأكيد موعدك مع ${d ? d.name : 'الطبيب'} في ${a.date} الساعة ${a.time}`, 'confirmation');
  }
  save();
  res.json({ success: true, message: 'تم تحديث حالة الموعد' });
});

app.put('/api/appointments/:id/attendance', (req, res) => {
  const { attended } = req.body;
  const a = db.appointments.find(a => a.id === parseInt(req.params.id));
  if (!a) return res.status(404).json({ success: false, message: 'الموعد غير موجود' });
  if (a.status === 'cancelled' || a.status === 'rejected') {
    return res.status(400).json({ success: false, message: 'لا يمكن تسجيل الحضور لموعد ملغي' });
  }
  if (a.attendanceMarkedAt) {
    return res.status(409).json({ success: false, message: 'تم تسجيل الحضور أو الغياب مسبقاً' });
  }
  const apptDate = new Date(a.date + 'T' + (a.time || '00:00'));
  if (isNaN(apptDate.getTime())) {
    return res.status(400).json({ success: false, message: 'تاريخ الموعد غير صالح' });
  }
  if (apptDate > new Date()) {
    return res.status(400).json({ success: false, message: 'لا يمكن تسجيل الحضور قبل موعد الموعد' });
  }
  a.status = 'completed';
  a.attended = attended !== false;
  if (attended === false && a.patient_id > 0) {
    const p = db.patients.find(p => p.id === a.patient_id);
    if (p) {
      if (p.attendancePoints === undefined) p.attendancePoints = 3;
      p.attendancePoints = Math.max(0, p.attendancePoints - 1);
      if (p.attendancePoints === 0) {
        const sevenDays = 7 * 24 * 60 * 60 * 1000;
        p.bookingBlockedUntil = new Date(Date.now() + sevenDays).toISOString();
      }
    }
  }
  a.attendanceMarkedAt = new Date().toISOString();
  save();
  res.json({
    success: true,
    message: a.attended ? 'تم تأكيد حضور المريض' : 'تم تسجيل غياب المريض',
    attended: a.attended
  });
});

app.put('/api/appointments/:id/reschedule', (req, res) => {
  const { date, time } = req.body;
  const a = db.appointments.find(a => a.id === parseInt(req.params.id));
  if (!a) return res.status(404).json({ success: false, message: 'الموعد غير موجود' });
  if (!date || !time) return res.status(400).json({ success: false, message: 'يرجى اختيار التاريخ والوقت' });
  if (date === a.date && time === a.time) {
    return res.status(400).json({ success: false, message: 'اختر موعداً مختلفاً عن الموعد الحالي' });
  }
  const d = db.doctors.find(d => d.id === a.doctor_id);
  if (isSlotBooked(a.doctor_id, date, time, a.id)) {
    return res.status(409).json({ success: false, message: 'هذا الموعد محجوز بالفعل' });
  }
  if (d) {
    const slotIdx = (d.availableSlots || []).findIndex(s => s.date === date && s.time === time);
    if (slotIdx === -1) return res.status(400).json({ success: false, message: 'هذا الموعد غير متاح' });
    const oldDate = a.date;
    const oldTime = a.time;
    removeDoctorSlot(d, date, time);
    addDoctorSlotIfFree(d, oldDate, oldTime);
  }
  a.date = date;
  a.time = time;
  a.status = 'confirmed';
  const p = db.patients.find(p => p.id === a.patient_id);
  if (p && d) {
    createNotification('patient', a.patient_id, 'إعادة جدولة موعد', `تمت إعادة جدولة موعدك مع ${d.name} إلى ${date} الساعة ${time}`, 'confirmation');
    createNotification('doctor', a.doctor_id, 'إعادة جدولة موعد', `أعاد المريض ${p.name} جدولة موعده إلى ${date} الساعة ${time}`, 'booking');
  }
  save();
  res.json({ success: true, message: 'تم إعادة جدولة الموعد' });
});

app.get('/api/appointments', (req, res) => {
  res.json(db.appointments.map(a => {
    const doc = db.doctors.find(d => d.id === a.doctor_id);
    const pat = db.patients.find(p => p.id === a.patient_id);
    const patientName = a.isManual ? a.patient_name_custom : (pat ? pat.name : '');
    return { ...a, doctorName: doc ? doc.name : '', patientName, specialization: doc ? doc.specialization : '' };
  }).sort((a, b) => (b.date||'').localeCompare(a.date||'') || (b.time||'').localeCompare(a.time||'')));
});

// ============ ADMIN API ============

// Stats dashboard
app.get('/api/admin/stats', adminAuth, (req, res) => {
  const today = new Date().toISOString().split('T')[0];
  const month = new Date().toISOString().slice(0, 7);
  const dailyAppts = db.appointments.filter(a => a.date === today);
  const monthlyAppts = db.appointments.filter(a => a.date.startsWith(month));
  const specCounts = {};
  db.doctors.filter(d => d.status === 'approved').forEach(d => { specCounts[d.specialization] = (specCounts[d.specialization] || 0) + 1; });
  const topSpecs = Object.entries(specCounts).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, count]) => ({ name, count }));

  res.json({
    doctors: { total: db.doctors.length, pending: db.doctors.filter(d => d.status === 'pending').length, approved: db.doctors.filter(d => d.status === 'approved').length, disabled: db.doctors.filter(d => d.status === 'disabled').length, rejected: db.doctors.filter(d => d.status === 'rejected').length },
    clinics: { total: db.clinics.length, active: db.clinics.filter(c => (c.status || 'active') !== 'disabled').length, disabled: db.clinics.filter(c => c.status === 'disabled').length },
    patients: { total: db.patients.length, active: db.patients.filter(p => p.status !== 'disabled').length, disabled: db.patients.filter(p => p.status === 'disabled').length },
    appointments: { total: db.appointments.length, today: dailyAppts.length, thisMonth: monthlyAppts.length, pending: db.appointments.filter(a => a.status === 'pending').length, confirmed: db.appointments.filter(a => a.status === 'confirmed').length, completed: db.appointments.filter(a => a.status === 'completed').length, cancelled: db.appointments.filter(a => a.status === 'cancelled').length },
    topSpecializations: topSpecs,
    recentUsers: [
      ...db.doctors.slice(-5).reverse().map(d => ({ id: d.id, name: d.name, type: 'doctor', status: d.status, createdAt: d.createdAt })),
      ...db.clinics.slice(-5).reverse().map(c => ({ id: c.id, name: c.name, type: 'clinic', status: c.status || 'active', createdAt: c.createdAt })),
      ...db.patients.slice(-5).reverse().map(p => ({ id: p.id, name: p.name, type: 'patient', status: p.status || 'active', createdAt: p.createdAt }))
    ].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')).slice(0, 8),
    topDoctors: db.doctors.filter(d => d.status === 'approved').sort((a, b) => (b.ratingCount || 0) - (a.ratingCount || 0)).slice(0, 5).map(d => ({ id: d.id, name: d.name, specialization: d.specialization, rating: d.rating, count: d.ratingCount }))
  });
});

// All doctors (with search & filter)
app.get('/api/admin/doctors', adminAuth, (req, res) => {
  let list = db.doctors.map(d => {
    const apptCount = db.appointments.filter(a => a.doctor_id === d.id).length;
    const clinic = d.clinic_id ? db.clinics.find(c => c.id === d.clinic_id) : null;
    return { ...d, appointmentCount: apptCount, clinicName: clinic ? clinic.name : null, password: undefined };
  });
  const { search, status } = req.query;
  if (status && status !== 'all') list = list.filter(d => d.status === status);
  if (search) {
    const s = search.toLowerCase();
    list = list.filter(d => d.name.toLowerCase().includes(s) || d.email.toLowerCase().includes(s) || d.specialization.toLowerCase().includes(s) || (d.city && d.city.toLowerCase().includes(s)));
  }
  res.json(list);
});

// Update doctor status
app.put('/api/admin/doctors/:id/status', adminAuth, (req, res) => {
  const { status, reason } = req.body;
  const d = db.doctors.find(d => d.id === parseInt(req.params.id));
  if (!d) return res.status(404).json({ success: false, message: 'الطبيب غير موجود' });
  d.status = status;
  if (reason) d.disableReason = reason;
  if (status === 'approved') d.disableReason = '';
  if (status === 'approved') createNotification('doctor', d.id, 'تم قبول حسابك', `مرحباً ${d.name}، تمت الموافقة على حسابك كطبيب في MYDOC. يمكنك الآن تسجيل الدخول وإدارة مواعيدك.`, 'account');
  if (status === 'rejected') createNotification('doctor', d.id, 'تم رفض حسابك', `عذراً ${d.name}، لم تتم الموافقة على حسابك. يرجى التواصل مع الإدارة للمزيد من المعلومات.`, 'account');
  save();
  logActivity(`تغيير حالة الطبيب ${d.name} إلى ${status}`, req.admin.name, reason || '');
  res.json({ success: true, message: 'تم تحديث الحالة' });
});

// Delete doctor
app.delete('/api/admin/doctors/:id', adminAuth, (req, res) => {
  const idx = db.doctors.findIndex(d => d.id === parseInt(req.params.id));
  if (idx === -1) return res.status(404).json({ success: false });
  const name = db.doctors[idx].name;
  db.doctors.splice(idx, 1);
  save();
  logActivity(`حذف الطبيب ${name}`, req.admin.name, '');
  res.json({ success: true, message: 'تم حذف الطبيب' });
});

// ===== CLINICS MANAGEMENT (admin) =====
// All clinics (with search & doctor counts)
app.get('/api/admin/clinics', adminAuth, (req, res) => {
  let list = db.clinics.map(c => ({
    id: c.id, name: c.name, email: c.email, phone: c.phone || '', location: c.location || '',
    status: c.status || 'active', createdAt: c.createdAt,
    doctorCount: db.doctors.filter(d => d.clinic_id === c.id).length
  }));
  const { search, status } = req.query;
  if (status && status !== 'all') list = list.filter(c => (c.status || 'active') === status);
  if (search) {
    const s = search.toLowerCase();
    list = list.filter(c => (c.name || '').toLowerCase().includes(s) || (c.email || '').toLowerCase().includes(s) || (c.location || '').toLowerCase().includes(s));
  }
  res.json(list);
});

// Doctors belonging to a specific clinic (admin)
app.get('/api/admin/clinics/:id/doctors', adminAuth, (req, res) => {
  const cid = parseInt(req.params.id);
  const list = db.doctors.filter(d => d.clinic_id === cid).map(d => ({
    id: d.id, name: d.name, specialization: d.specialization, email: d.email,
    status: d.status, isOnline: d.isOnline || false,
    appointmentCount: db.appointments.filter(a => a.doctor_id === d.id).length
  }));
  res.json(list);
});

// Update clinic status (enable / disable)
app.put('/api/admin/clinics/:id/status', adminAuth, (req, res) => {
  const { status } = req.body;
  const c = db.clinics.find(c => c.id === parseInt(req.params.id));
  if (!c) return res.status(404).json({ success: false, message: 'العيادة غير موجودة' });
  c.status = status;
  save();
  logActivity(`تغيير حالة العيادة ${c.name} إلى ${status}`, req.admin.name, '');
  res.json({ success: true, message: 'تم تحديث الحالة' });
});

// Delete clinic (doctors keep their accounts, just unlinked)
app.delete('/api/admin/clinics/:id', adminAuth, (req, res) => {
  const idx = db.clinics.findIndex(c => c.id === parseInt(req.params.id));
  if (idx === -1) return res.status(404).json({ success: false });
  const clinic = db.clinics[idx];
  db.doctors.forEach(d => { if (d.clinic_id === clinic.id) d.clinic_id = null; });
  db.clinics.splice(idx, 1);
  db.sessions = db.sessions.filter(s => !(s.userType === 'clinic' && s.userId === clinic.id));
  save();
  logActivity(`حذف العيادة ${clinic.name}`, req.admin.name, '');
  res.json({ success: true, message: 'تم حذف العيادة' });
});

// All patients
app.get('/api/admin/patients', adminAuth, (req, res) => {
  let list = db.patients.map(p => {
    const apptCount = db.appointments.filter(a => a.patient_id === p.id).length;
    return { ...p, appointmentCount: apptCount, password: undefined };
  });
  const { search, status } = req.query;
  if (status && status !== 'all') list = list.filter(p => (p.status || 'active') === status);
  if (search) {
    const s = search.toLowerCase();
    list = list.filter(p => p.name.toLowerCase().includes(s) || p.email.toLowerCase().includes(s) || (p.phone && p.phone.includes(s)));
  }
  res.json(list);
});

// Update patient status
app.put('/api/admin/patients/:id/status', adminAuth, (req, res) => {
  const { status } = req.body;
  const p = db.patients.find(p => p.id === parseInt(req.params.id));
  if (!p) return res.status(404).json({ success: false });
  p.status = status;
  save();
  logActivity(`تغيير حالة المريض ${p.name} إلى ${status}`, req.admin.name, '');
  res.json({ success: true, message: 'تم التحديث' });
});

// Delete patient
app.delete('/api/admin/patients/:id', adminAuth, (req, res) => {
  const idx = db.patients.findIndex(p => p.id === parseInt(req.params.id));
  if (idx === -1) return res.status(404).json({ success: false });
  const name = db.patients[idx].name;
  db.patients.splice(idx, 1);
  save();
  logActivity(`حذف المريض ${name}`, req.admin.name, '');
  res.json({ success: true, message: 'تم حذف المريض' });
});

// Messages
app.get('/api/admin/messages', adminAuth, (req, res) => {
  res.json(db.messages.slice(-100).reverse());
});

app.post('/api/admin/messages', adminAuth, (req, res) => {
  const { userId, userType, text } = req.body;
  db.counters.messages++;
  db.messages.push({
    id: db.counters.messages, userId, userType, text, fromAdmin: true,
    adminName: req.admin.name, createdAt: new Date().toISOString(), read: false
  });
  save();
  logActivity(`رسالة إلى ${userType} #${userId}`, req.admin.name, text.substring(0, 50));
  res.json({ success: true, message: 'تم إرسال الرسالة' });
});

// Get messages for a specific user (doctor/patient)
app.get('/api/messages/:userType/:userId', (req, res) => {
  const { userType, userId } = req.params;
  const msgs = (db.messages || [])
    .filter(m => m.userType === userType && m.userId == userId)
    .slice(-50).reverse();
  res.json(msgs);
});

// Activity log
app.get('/api/admin/activity-log', adminAuth, (req, res) => {
  res.json(db.activityLog.slice(-100).reverse());
});

// Complaints
app.post('/api/admin/complaints', (req, res) => {
  const { userId, userType, subject, message } = req.body;
  db.counters.complaints++;
  db.complaints.push({
    id: db.counters.complaints, userId, userType, subject, message,
    status: 'open', response: '', createdAt: new Date().toISOString()
  });
  save();
  res.json({ success: true, message: 'تم استلام الشكوى' });
});

app.get('/api/admin/complaints', adminAuth, (req, res) => {
  let list = db.complaints.slice().reverse();
  const { status } = req.query;
  if (status && status !== 'all') list = list.filter(c => c.status === status);
  res.json(list);
});

app.put('/api/admin/complaints/:id', adminAuth, (req, res) => {
  const { response, status } = req.body;
  const c = db.complaints.find(c => c.id === parseInt(req.params.id));
  if (!c) return res.status(404).json({ success: false });
  if (response) c.response = response;
  if (status) c.status = status;
  save();
  logActivity(`رد على شكوى #${c.id}`, req.admin.name, '');
  res.json({ success: true });
});

// Content management
app.get('/api/admin/content', adminAuth, (req, res) => {
  if (!db.content) db.content = {};
  res.json(db.content);
});

app.put('/api/admin/content', adminAuth, (req, res) => {
  const { section, value } = req.body;
  if (section === 'contact' || section === 'faq') {
    try { db.staticContent[section] = JSON.parse(value); } catch (e) { db.staticContent[section] = value; }
    save();
    logActivity(`تحديث المحتوى: ${section}`, req.admin.name, '');
    return res.json({ success: true });
  }
  if (!db.content) db.content = {};
  db.content[section] = value;
  if (section === 'privacy') db.staticContent[section] = value;
  if (section === 'terms') db.staticContent[section] = value;
  save();
  logActivity(`تحديث المحتوى: ${section}`, req.admin.name, '');
  res.json({ success: true });
});

// Public content (no auth)
app.get('/api/content', (req, res) => {
  res.json(db.staticContent || { contact: null, faq: [], privacy: '', terms: '' });
});

// Backup
app.post('/api/admin/backup', adminAuth, (req, res) => {
  const backupPath = path.join(__dirname, `backup-${Date.now()}.json`);
  fs.writeFileSync(backupPath, JSON.stringify(db, null, 2));
  logActivity('نسخ احتياطي', req.admin.name, '');
  res.json({ success: true, message: 'تم إنشاء النسخة الاحتياطية', path: backupPath });
});

// Export
app.get('/api/admin/export/:type', adminAuth, (req, res) => {
  const { type } = req.params;
  let data = [];
  if (type === 'doctors') data = db.doctors.map(d => ({ name: d.name, email: d.email, specialization: d.specialization, phone: d.phone, city: d.city, status: d.status, rating: d.rating, createdAt: d.createdAt }));
  else if (type === 'patients') data = db.patients.map(p => ({ name: p.name, email: p.email, phone: p.phone, status: p.status || 'active', createdAt: p.createdAt }));
  else if (type === 'appointments') data = db.appointments.map(a => {
    const doc = db.doctors.find(d => d.id === a.doctor_id);
    const pat = db.patients.find(p => p.id === a.patient_id);
    return { id: a.id, patient: pat ? pat.name : '', doctor: doc ? doc.name : '', date: a.date, time: a.time, status: a.status, notes: a.notes, createdAt: a.createdAt };
  });
  res.json({ success: true, data });
});

// Login attempts
app.get('/api/admin/login-attempts', adminAuth, (req, res) => {
  res.json(db.loginAttempts.slice(-100).reverse());
});

// ============ DOCTOR CHAT ============
// Get patients who have appointments with this doctor (for chat)
app.get('/api/doctor/:id/chat-patients', (req, res) => {
  const did = parseInt(req.params.id);
  const patientIds = [...new Set(db.appointments.filter(a => a.doctor_id === did).map(a => a.patient_id))];
  const patients = patientIds.map(pid => {
    if (pid === 0) return null;
    const p = db.patients.find(pat => pat.id === pid);
    if (!p) return null;
    const lastMsg = db.doctorChats.filter(m => m.doctor_id === did && m.patient_id === pid).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    const unread = db.doctorChats.filter(m => m.doctor_id === did && m.patient_id === pid && m.sender === 'patient' && !m.read).length;
    const key = did + '_' + pid;
    const canReply = !!db.patientCanReply[key];
    let lastMsgText = lastMsg ? lastMsg.text : '';
    if (lastMsg && (!lastMsg.text || lastMsg.type !== 'text')) {
      const typeLabels = { image: '📷 صورة', file: '📎 ملف', voice: '🎙️ رسالة صوتية' };
      lastMsgText = typeLabels[lastMsg.type] || lastMsg.text || '';
    }
    return { id: p.id, name: p.name, phone: p.phone, email: p.email, lastMessage: lastMsg ? lastMsgText : '', lastTime: lastMsg ? lastMsg.createdAt : '', unread, canReply };
  }).filter(Boolean);
  res.json(patients);
});

// Get messages between doctor and patient
app.get('/api/doctor/:doctorId/chat/:patientId', (req, res) => {
  const did = parseInt(req.params.doctorId);
  const pid = parseInt(req.params.patientId);
  const messages = db.doctorChats.filter(m => m.doctor_id === did && m.patient_id === pid)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  // Mark messages as read
  db.doctorChats.forEach(m => {
    if (m.doctor_id === did && m.patient_id === pid && m.sender === 'patient' && !m.read) m.read = true;
  });
  save();
  res.json(messages);
});

// Send message from doctor to patient
app.post('/api/doctor/chat/send', (req, res) => {
  const { doctor_id, patient_id, text, type, attachment } = req.body;
  if (!doctor_id || !patient_id) return res.status(400).json({ success: false, message: 'البيانات غير مكتملة' });
  if (!text && !attachment) return res.status(400).json({ success: false, message: 'الرسالة فارغة' });
  db.counters.doctorChats++;
  const msg = {
    id: db.counters.doctorChats,
    doctor_id: parseInt(doctor_id),
    patient_id: parseInt(patient_id),
    sender: 'doctor',
    text: (text || '').trim(),
    type: type || 'text',
    attachment: attachment || null,
    read: true,
    createdAt: new Date().toISOString()
  };
  db.doctorChats.push(msg);
  save();
  res.json({ success: true, message: 'تم إرسال الرسالة', msg });
});

// Send message from patient to doctor
app.post('/api/patient/chat/send', (req, res) => {
  const { patient_id, doctor_id, text, type, attachment } = req.body;
  if (!patient_id || !doctor_id) return res.status(400).json({ success: false, message: 'البيانات غير مكتملة' });
  if (!text && !attachment) return res.status(400).json({ success: false, message: 'الرسالة فارغة' });
  const key = parseInt(doctor_id) + '_' + parseInt(patient_id);
  if (!db.patientCanReply[key]) return res.status(403).json({ success: false, message: 'لا يمكنك إرسال رسالة الآن. التواصل يبدأ من الطبيب فقط.' });
  db.counters.doctorChats++;
  const msg = {
    id: db.counters.doctorChats,
    doctor_id: parseInt(doctor_id),
    patient_id: parseInt(patient_id),
    sender: 'patient',
    text: (text || '').trim(),
    type: type || 'text',
    attachment: attachment || null,
    read: false,
    createdAt: new Date().toISOString()
  };
  db.doctorChats.push(msg);
  save();
  res.json({ success: true, message: 'تم إرسال الرسالة', msg });
});

// Doctor toggles patient reply permission
app.post('/api/doctor/chat/toggle-reply', (req, res) => {
  const { doctor_id, patient_id } = req.body;
  if (!doctor_id || !patient_id) return res.status(400).json({ success: false, message: 'البيانات غير مكتملة' });
  const key = parseInt(doctor_id) + '_' + parseInt(patient_id);
  db.patientCanReply[key] = !db.patientCanReply[key];
  save();
  res.json({ success: true, enabled: db.patientCanReply[key] });
});

// Get unread count for doctor
app.get('/api/doctor/:id/chat/unread', (req, res) => {
  const did = parseInt(req.params.id);
  const count = db.doctorChats.filter(m => m.doctor_id === did && m.sender === 'patient' && !m.read).length;
  res.json({ count });
});

// Get conversations for a patient (doctor list)
app.get('/api/patient/:id/chat-doctors', (req, res) => {
  const pid = parseInt(req.params.id);
  const doctorIds = [...new Set(db.appointments.filter(a => a.patient_id === pid).map(a => a.doctor_id))];
  const doctors = doctorIds.map(did => {
    const d = db.doctors.find(doc => doc.id === did);
    if (!d) return null;
    const lastMsg = db.doctorChats.filter(m => m.doctor_id === did && m.patient_id === pid).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    const unread = db.doctorChats.filter(m => m.doctor_id === did && m.patient_id === pid && m.sender === 'doctor' && !m.read).length;
    const key = did + '_' + pid;
    const canReply = !!db.patientCanReply[key];
    let lastMsgText = lastMsg ? lastMsg.text : '';
    if (lastMsg && (!lastMsg.text || lastMsg.type !== 'text')) {
      const typeLabels = { image: '📷 صورة', file: '📎 ملف', voice: '🎙️ رسالة صوتية' };
      lastMsgText = typeLabels[lastMsg.type] || lastMsg.text || '';
    }
    return { id: d.id, name: d.name, specialization: d.specialization, image: d.image, lastMessage: lastMsg ? lastMsgText : '', lastTime: lastMsg ? lastMsg.createdAt : '', unread, canReply };
  }).filter(Boolean);
  res.json(doctors);
});

// Get messages between patient and doctor
app.get('/api/patient/:patientId/chat/:doctorId', (req, res) => {
  const pid = parseInt(req.params.patientId);
  const did = parseInt(req.params.doctorId);
  const messages = db.doctorChats.filter(m => m.doctor_id === did && m.patient_id === pid)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  // Mark doctor messages as read
  db.doctorChats.forEach(m => {
    if (m.doctor_id === did && m.patient_id === pid && m.sender === 'doctor' && !m.read) m.read = true;
  });
  save();
  res.json(messages);
});

// Upload chat file (image, document, voice)
app.post('/api/chat/upload', chatUpload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, message: 'لم يتم رفع الملف' });
  res.json({ success: true, url: '/uploads/chat/' + req.file.filename, name: req.file.originalname, size: req.file.size, mime: req.file.mimetype });
});

// ============ HEALTH & STATUS ============
app.get('/health', (req, res) => {
  res.json({ status: 'ok', uptime: process.uptime(), timestamp: new Date().toISOString() });
});

// ============ FRONTEND ============
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/') || req.path.startsWith('/uploads/')) return next();
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Error handler
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ success: false, message: 'خطأ في الخادم' });
});

app.use((req, res) => {
  res.status(404).json({ success: false, message: 'المسار غير موجود' });
});

async function startup() {
  const fbReady = initFirebase();
  if (fbReady) {
    try {
      const fbData = await loadFromFirebase();
      if (fbData) {
        db = normalizeDB(fbData);
        saveDB(db); // refresh local cache
        console.log('☁️  متصل بـ Firebase Realtime Database — تم تحميل البيانات السحابية');
      } else {
        // First run on a fresh Firebase node: seed it from local/default data
        db = initDB();
        await saveToFirebase(db);
        console.log('☁️  متصل بـ Firebase — تم رفع البيانات الأولية إلى السحابة');
      }
    } catch (e) {
      console.error('⚠️  فشل تحميل البيانات من Firebase، سيتم استخدام data.json المحلي:', e.message);
      db = initDB();
    }
  } else {
    db = initDB();
    console.log('💾 التخزين المحلي (data.json) — Firebase غير مُعدّ (راجع .env.example)');
  }

  // Auto-remove expired available slots: on startup and every minute
  cleanupPastSlots();
  setInterval(cleanupPastSlots, 60 * 1000);

  app.listen(PORT, '0.0.0.0', () => {
    console.log('');
    console.log('✅ MYDOC يعمل الآن');
    console.log(`   افتح المتصفح على: http://localhost:${PORT}`);
    console.log('   ⚠️  لا تفتح index.html مباشرة — يجب تشغيل npm start');
    console.log('');
  });
}

startup();
process.on('uncaughtException', err => console.error('❌', err));
process.on('unhandledRejection', err => console.error('❌', err));