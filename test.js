// ============================================================
// اختبار الاتصال بقاعدة بيانات Firestore
// التشغيل:  node test.js
// ============================================================
const db = require('./firebase');

async function testConnection() {
  try {
    const docRef = await db.collection('test').add({
      name: 'Cursor Test',
      createdAt: new Date().toISOString(),
    });
    console.log('✅ نجح الاتصال بـ Firestore!');
    console.log('   تمت إضافة المستند بنجاح. ID:', docRef.id);
    process.exit(0);
  } catch (error) {
    console.error('❌ فشل الاتصال بقاعدة البيانات:');
    console.error('   ' + error.message);
    process.exit(1);
  }
}

testConnection();
