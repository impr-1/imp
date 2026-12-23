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
const list = (v) => text(v, 6000).split(/[,،\n]/).map((s) => s.trim()).filter(Boolean);
const sizeList = (v) => text(v, 200).split(/[\s,،\-\/|]+/).filter(Boolean);
const docs = (snap) => snap.docs.map((d) => ({ id: d.id, ...d.data() }));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 4 } })
  .fields(['design_front', 'preview_front', 'design_back', 'preview_back'].map((name) => ({ name, maxCount: 1 })));
const TYPES = ['shirt', 'hoodie', 'mug', 'cap', 'bag', 'case'];
const isImage = (b) =>
  b.subarray(0, 4).toString('hex') === '89504e47' || b.subarray(0, 3).toString('hex') === 'ffd8ff';
// حسابان لـ Cloudinary: الثاني اختياري في CLOUDINARY_URL_2
const accounts = [CLOUDINARY_URL, process.env.CLOUDINARY_URL_2].filter(Boolean).map((value) => {
  const u = new URL(value.trim());
  return { cloud_name: u.hostname, api_key: decodeURIComponent(u.username), api_secret: decodeURIComponent(u.password) };
});
const uploadTo = (n, file, folder) => new Promise((ok, no) =>
  cloudinary.uploader.upload_stream({ ...accounts[n], folder, resource_type: 'image' },
    (e, r) => (e ? no(e) : ok({ secure_url: r.secure_url, public_id: n + ':' + r.public_id }))).end(file.buffer));
let turn = 0;
async function toCloud(file, folder = 'orders') {
  const first = turn++ % accounts.length;
  try {
    return await uploadTo(first, file, folder);
  } catch (e) {
    if (accounts.length < 2) throw e;
    console.error('فشل الرفع في الحساب ' + (first + 1), e.message);
    return uploadTo((first + 1) % accounts.length, file, folder);
  }
}
// المعرف يبدأ برقم الحساب، والمعرفات القديمة بلا رقم تخص الحساب الأول
function remove(id) {
  const m = id.match(/^(\d):(.*)$/);
  const account = accounts[m ? Number(m[1]) : 0];
  return account ? cloudinary.uploader.destroy(m ? m[2] : id, { ...account }) : Promise.resolve();
}

app.get('/', (req, res) => res.sendFile(page));

app.get('/api/products', wrap(async (req, res) => res.json(docs(await products.get()))));

app.get('/api/settings', wrap(async (req, res) => res.json((await db.collection('meta').doc('settings').get()).data() || {})));

app.post('/api/orders', limit(30), upload, wrap(async (req, res) => {
  const b = req.body;
  const sides = ['front', 'back']
    .map((side) => ({ side, design: req.files?.['design_' + side]?.[0], preview: req.files?.['preview_' + side]?.[0] }))
    .filter((x) => x.design || x.preview);
  if (!sides.length || !sides.every((x) => x.design && x.preview && isImage(x.design.buffer) && isImage(x.preview.buffer)))
    return fail(res, 'ارفع صورة PNG أو JPG');
  const name = text(b.name, 60), phone = text(b.phone, 15), wilaya = text(b.wilaya, 40), address = text(b.address, 200);
  const qty = Number(b.qty);
  if (!name || !/^0[5-7]\d{8}$/.test(phone) || !/^(0[1-9]|[1-5]\d|6\d) - /.test(wilaya) || !address || !Number.isInteger(qty) || qty < 1 || qty > 100)
    return fail(res, 'تأكد من المعلومات ورقم الهاتف');
  const snap = await products.doc(text(b.productId, 40).replace(/\//g, '') || '-').get();
  const p = snap.data();
  if (!p || !p.available) return fail(res, 'المنتج غير متوفر');
  if (p.sizes.length && !p.sizes.includes(b.size)) return fail(res, 'اختر المقاس');
  if (p.colors.length && !p.colors.includes(b.color)) return fail(res, 'اختر اللون');

  const back = sides.some((x) => x.side === 'back');
  if (back && ['cap', 'case'].includes(p.type)) return fail(res, 'هذا المنتج يُطبع من الأمام فقط');
  const model = p.type === 'case' ? text(b.model, 60) : '';
  if (p.type === 'case' && (!model || (p.models?.length && !p.models.includes(model)))) return fail(res, 'اختر نوع الهاتف');
  const images = [];
  const saved = await Promise.all(sides.map(async (x) => {
    const [d, v] = await Promise.all([toCloud(x.design), toCloud(x.preview)]);
    images.push(d.public_id, v.public_id);
    return { side: x.side, design: d.secure_url, preview: v.secure_url };
  }));
  await orders.add({
    name, phone, wilaya, address, qty, model, size: text(b.size, 20), color: text(b.color, 20), note: text(b.note, 300),
    product: p.name, total: (p.price + (sides.length === 2 ? p.backPrice || 0 : 0)) * qty, // السعر يحسبه السيرفر فقط
    sides: saved, images,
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
  const [o, p, s, d] = await Promise.all([orders.orderBy('createdAt', 'desc').limit(2000).get(), products.get(), statsRef.get(), db.collection('days').get()]);
  res.json({ days: docs(d), orders: docs(o), products: docs(p), stats: s.data() || { delivered: 0, revenue: 0 } });
}));

admin.post('/products', wrap(async (req, res) => {
  const b = req.body, name = text(b.name, 60), price = Number(b.price);
  if (!name || !(price > 0)) return fail(res, 'اكتب الاسم والسعر');
  const ref = await products.add({ models: list(b.models), name, price, type: TYPES.includes(b.type) ? b.type : 'shirt', backPrice: Math.max(0, Number(b.backPrice) || 0), sizes: sizeList(b.sizes).length ? sizeList(b.sizes) : ['shirt', 'hoodie'].includes(b.type) ? ['S', 'M', 'L', 'XL', 'XXL'] : [], colors: list(b.colors), available: true });
  res.json({ id: ref.id });
}));
admin.post('/seed', wrap(async (req, res) => {
  const names = ['قميص قطني', 'هودي', 'كأس سيراميك', 'قبعة', 'حقيبة قماشية', 'غلاف هاتف'];
  const batch = db.batch();
  TYPES.forEach((type, i) => batch.set(products.doc('starter-' + type), {
    name: names[i], type, price: 1000, backPrice: 0, available: false,
    sizes: ['shirt', 'hoodie'].includes(type) ? ['S', 'M', 'L', 'XL', 'XXL'] : [], colors: ['أبيض', 'أسود'],
  }));
  await batch.commit();
  res.json({ ok: true });
}));
admin.patch('/products/:id', wrap(async (req, res) => {
  const b = req.body, change = {};
  if (b.sizes !== undefined) change.sizes = sizeList(b.sizes);
  if (b.models !== undefined) change.models = list(b.models);
  const { side, rect } = b.area || {};
  if (['front', 'back'].includes(side) && Array.isArray(rect) && rect.length === 4 &&
      rect.every((n) => Number.isFinite(n) && n >= 0 && n <= 500) && rect[2] >= 20 && rect[3] >= 20)
    change['areas.' + side] = rect;
  if (b.colors !== undefined) change.colors = list(b.colors);
  if (Number(b.price) > 0) change.price = Number(b.price);
  if (typeof b.available === 'boolean') change.available = b.available;
  if (!Object.keys(change).length) return fail(res, 'قيمة غير صحيحة');
  await products.doc(req.params.id).update(change);
  res.json({ ok: true });
}));
admin.post('/products/:id/photo/:side', multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } }).single('photo'), wrap(async (req, res) => {
  const { id, side } = req.params;
  if (!['front', 'back'].includes(side) || !req.file || !isImage(req.file.buffer)) return fail(res, 'صورة غير صالحة');
  const ref = products.doc(id);
  const p = (await ref.get()).data();
  if (!p) return fail(res, 'المنتج غير موجود', 404);
  const color = text(req.query.color, 20);
  if (color && !p.colors.includes(color)) return fail(res, 'اللون غير موجود');
  const field = color ? `colorPhotos.${color}.${side}` : `photos.${side}`;
  const key = color ? `${color}_${side}` : side;
  const r = await toCloud(req.file, 'products');
  await ref.update({ [field]: r.secure_url, [`photoIds.${key}`]: r.public_id });
  if (p.photoIds?.[key]) await remove(p.photoIds[key]);
  res.json({ ok: true });
}));
admin.put('/settings', wrap(async (req, res) => {
  const b = req.body;
  const link = (v) => (/^https:\/\//.test(text(v, 500)) ? text(v, 500) : '');
  await db.collection('meta').doc('settings').set({
    whatsapp: text(b.whatsapp, 20).replace(/\D/g, ''),
    instagram: link(b.instagram), facebook: link(b.facebook), maps: link(b.maps),
  });
  res.json({ ok: true });
}));
admin.delete('/products/:id', wrap(async (req, res) => {
  const ref = products.doc(req.params.id);
  const ids = Object.values((await ref.get()).data()?.photoIds || {});
  await ref.delete();
  await Promise.allSettled(ids.map((id) => remove(id)));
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
    if (delivered) {
      const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Algiers' }).format(Date.now());
      t.set(db.collection('days').doc(day), { count: FieldValue.increment(1), revenue: FieldValue.increment(o.total) }, { merge: true });
    }
    t.delete(ref);
    return o;
  });
  if (!order) return fail(res, 'أكد الطلب أولاً أو حدّث الصفحة');
  await Promise.allSettled(order.images.map((id) => remove(id)));
  res.json({ ok: true });
}));
app.use('/api/admin', admin);

app.use((err, req, res, next) => {
  console.error(err);
  fail(res, err.code === 'LIMIT_FILE_SIZE' ? 'الصورة أكبر من 8MB' : 'حدث خطأ، حاول مجدداً', err.code ? 400 : 500);
});
app.listen(PORT, () => console.log('يعمل على المنفذ ' + PORT));
