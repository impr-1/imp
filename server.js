const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { v2: cloudinary } = require('cloudinary'); // يقرأ CLOUDINARY_URL
const { initializeApp, cert } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');

const { ADMIN_PASSWORD, JWT_SECRET, FIREBASE_SERVICE_ACCOUNT, CLOUDINARY_URL, PORT = 3000 } = process.env;
if (!ADMIN_PASSWORD || !JWT_SECRET || !FIREBASE_SERVICE_ACCOUNT || !CLOUDINARY_URL) {
  console.error('متغيرات البيئة ناقصة');
  process.exit(1);
}
initializeApp({ credential: cert(JSON.parse(FIREBASE_SERVICE_ACCOUNT)) });
const db = getFirestore();
const products = db.collection('products');
const orders = db.collection('orders');
const statsRef = db.collection('meta').doc('stats');

const page = path.join(__dirname, 'index.html');
const inline = fs.readFileSync(page, 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1].replace(/\r\n?/g, '\n');
const hash = `'sha256-${crypto.createHash('sha256').update(inline).digest('base64')}'`;

const app = express();
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: { directives: {
  scriptSrc: [hash],
  styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
  fontSrc: ['https://fonts.gstatic.com'],
  imgSrc: ["'self'", 'data:', 'blob:', 'https://res.cloudinary.com'],
} } }));
app.use(express.json({ limit: '10kb' }));

const limit = (max) => rateLimit({ windowMs: 15 * 60 * 1000, limit: max, message: { error: 'محاولات كثيرة، حاول لاحقاً' } });
const wrap = (fn) => (req, res, next) => fn(req, res).catch(next);
const fail = (res, msg, code = 400) => res.status(code).json({ error: msg });
const text = (v, max) => String(v ?? '').trim().slice(0, max);
const list = (v) => text(v, 200).split(/[,،]/).map((s) => s.trim()).filter(Boolean);
const docs = (snap) => snap.docs.map((d) => ({ id: d.id, ...d.data() }));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 2 } })
  .fields([{ name: 'design', maxCount: 1 }, { name: 'preview', maxCount: 1 }]);
const isImage = (b) =>
  b.subarray(0, 4).toString('hex') === '89504e47' || b.subarray(0, 3).toString('hex') === 'ffd8ff';
const toCloud = (file) => new Promise((ok, no) =>
  cloudinary.uploader.upload_stream({ folder: 'orders', resource_type: 'image' }, (e, r) => (e ? no(e) : ok(r))).end(file.buffer));

app.get('/', (req, res) => res.sendFile(page));

app.get('/api/products', wrap(async (req, res) => res.json(docs(await products.get()))));

app.post('/api/orders', limit(10), upload, wrap(async (req, res) => {
  const b = req.body;
  const design = req.files?.design?.[0];
  const preview = req.files?.preview?.[0];
  if (!design || !preview || !isImage(design.buffer) || !isImage(preview.buffer))
    return fail(res, 'ارفع صورة PNG أو JPG');
  const name = text(b.name, 60), phone = text(b.phone, 15), wilaya = text(b.wilaya, 40), address = text(b.address, 200);
  const qty = Number(b.qty);
  if (!name || !/^0[5-7]\d{8}$/.test(phone) || !wilaya || !address || !Number.isInteger(qty) || qty < 1 || qty > 100)
    return fail(res, 'تأكد من المعلومات ورقم الهاتف');
  const snap = await products.doc(text(b.productId, 40).replace(/\//g, '') || '-').get();
  const p = snap.data();
  if (!p || !p.available) return fail(res, 'المنتج غير متوفر');
  if (!p.sizes.includes(b.size) && p.sizes.length) return fail(res, 'اختر المقاس');

  const [d, v] = await Promise.all([toCloud(design), toCloud(preview)]);
  await orders.add({
    name, phone, wilaya, address, qty, size: text(b.size, 20), color: text(b.color, 20), note: text(b.note, 300),
    product: p.name, total: p.price * qty, // السعر يحسبه السيرفر فقط
    design: d.secure_url, preview: v.secure_url, images: [d.public_id, v.public_id],
    status: 'new', createdAt: Date.now(),
  });
  res.json({ ok: true });
}));

const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();
app.post('/api/admin/login', limit(8), (req, res) => {
  if (!crypto.timingSafeEqual(digest(req.body?.password), digest(ADMIN_PASSWORD))) return fail(res, 'كلمة السر خاطئة', 401);
  res.json({ token: jwt.sign({ admin: true }, JWT_SECRET, { expiresIn: '8h' }) });
});

const admin = express.Router();
admin.use((req, res, next) => {
  try {
    jwt.verify((req.headers.authorization || '').slice(7), JWT_SECRET, { algorithms: ['HS256'] });
    next();
  } catch { fail(res, 'سجل الدخول من جديد', 401); }
});

admin.get('/data', wrap(async (req, res) => {
  const [o, p, s] = await Promise.all([orders.orderBy('createdAt', 'desc').limit(200).get(), products.get(), statsRef.get()]);
  res.json({ orders: docs(o), products: docs(p), stats: s.data() || { delivered: 0, revenue: 0 } });
}));

admin.post('/products', wrap(async (req, res) => {
  const b = req.body, name = text(b.name, 60), price = Number(b.price);
  if (!name || !(price > 0)) return fail(res, 'اكتب الاسم والسعر');
  await products.add({ name, price, type: b.type === 'mug' ? 'mug' : 'shirt', sizes: list(b.sizes), colors: list(b.colors), available: true });
  res.json({ ok: true });
}));
admin.patch('/products/:id', wrap(async (req, res) => {
  await products.doc(req.params.id).update({ available: req.body.available === true });
  res.json({ ok: true });
}));
admin.delete('/products/:id', wrap(async (req, res) => {
  await products.doc(req.params.id).delete();
  res.json({ ok: true });
}));

admin.post('/orders/:id/confirm', wrap(async (req, res) => {
  await orders.doc(req.params.id).update({ status: 'confirmed' });
  res.json({ ok: true });
}));

// deliver: يسجل الربح ثم يحذف الطلب. cancel: يحذف فقط
admin.delete('/orders/:id', wrap(async (req, res) => {
  const ref = orders.doc(req.params.id);
  const delivered = req.query.delivered === '1';
  const order = await db.runTransaction(async (t) => {
    const o = (await t.get(ref)).data();
    if (!o || (delivered && o.status !== 'confirmed')) return null;
    if (delivered) t.set(statsRef, { delivered: FieldValue.increment(1), revenue: FieldValue.increment(o.total) }, { merge: true });
    t.delete(ref);
    return o;
  });
  if (!order) return fail(res, 'أكد الطلب أولاً أو حدّث الصفحة');
  await Promise.allSettled(order.images.map((id) => cloudinary.uploader.destroy(id)));
  res.json({ ok: true });
}));
app.use('/api/admin', admin);

app.use((err, req, res, next) => {
  console.error(err);
  fail(res, err.code === 'LIMIT_FILE_SIZE' ? 'الصورة أكبر من 8MB' : 'حدث خطأ، حاول مجدداً', err.code ? 400 : 500);
});
app.listen(PORT, () => console.log('يعمل على المنفذ ' + PORT));
