// 🔴 FORCE IPV4 — MUST BE FIRST
const dns = require("dns");

// Override dns.lookup to allow only IPv4 (Fixes Render/Supabase ENETUNREACH)
const originalLookup = dns.lookup;
dns.lookup = (hostname, options, callback) => {
  if (typeof options === "function") {
    callback = options;
    options = {};
  }
  options = options || {};
  // Force IPv4
  options.family = 4;
  return originalLookup(hostname, options, callback);
};

if (dns.setDefaultResultOrder) {
  dns.setDefaultResultOrder("ipv4first");
}

const express = require("express");
const session = require("express-session");
const bodyParser = require("body-parser");
const path = require("path");
const db = require("./db"); // Use the new PG module

const app = express();

// Middleware
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

// 🔥 CRITICAL: Serve static files BEFORE session middleware
// This allows login page, CSS, JS, images to load even if DB is not connected
app.use("/css", express.static(path.join(__dirname, "../frontend/css")));
app.use("/js", express.static(path.join(__dirname, "../frontend/js")));
app.use("/images", express.static(path.join(__dirname, "../frontend/images")));
app.use("/pic", express.static(path.join(__dirname, "pic")));

// 🚀 PRODUCTION STARTUP: Use memory session store with warning suppression
// For production with multiple instances, consider Redis or sticky sessions
const isProduction = process.env.NODE_ENV === "production";
app.set("trust proxy", 1); // Trust first proxy (Render)

// Suppress MemoryStore warning in production
const MemoryStore = session.MemoryStore;

// Only show warning in development
if (!isProduction) {
  console.log("⚠️ Using MemoryStore - not suitable for production scaling");
}

// كوكي الجلسة: Secure يرسلها المتصفح فقط على HTTPS.
// إذا وضعت NODE_ENV=production وتفتح الموقع على http://localhost فلن يُحفظ الكوكي → يبدو أن تسجيل الدخول لا يعمل.
// عيّن SESSION_COOKIE_SECURE=false للتجربة على HTTP (محلي فقط). على Render مع HTTPS اترك الافتراضي.
const sessionCookieSecure =
  process.env.SESSION_COOKIE_SECURE === "true"
    ? true
    : process.env.SESSION_COOKIE_SECURE === "false"
      ? false
      : isProduction;

if (isProduction && !sessionCookieSecure) {
  console.warn(
    "⚠️ SESSION_COOKIE_SECURE=false — الجلسة تعمل على HTTP؛ استخدم هذا للتطوير المحلي فقط.",
  );
}

app.use(
  session({
    secret: process.env.SESSION_SECRET || "secret-key",
    resave: false,
    saveUninitialized: false,
    rolling: true,
    store: new MemoryStore({
      checkPeriod: 86400000, // Clear expired sessions every 24h
    }),
    cookie: {
      secure: sessionCookieSecure,
      httpOnly: true,
      sameSite: "lax",
      maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
    },
  }),
);

// Authentication middleware - protect index.html
const requireAuth = (req, res, next) => {
  if (req.session && req.session.userId) {
    return next();
  }
  res.redirect("/login.html");
};

// Helper: ZATCA TLV QR generator
function generateZatcaTLV(sellerName, vatNumber, timestamp, total, vat, customerName, customerVat, includeCustomer = true) {
  const seller = sellerName || "مؤسسة عيسي يوسف العامر للتخليص الجمركي";
  const vatNum = vatNumber || "310137521300003";

  const tags = [
    { id: 1, value: seller },
    { id: 2, value: vatNum },
    { id: 3, value: timestamp },
    { id: 4, value: String(total) },
    { id: 5, value: String(vat) },
  ];

  if (includeCustomer) {
    if (customerName && String(customerName).trim()) {
      tags.push({ id: 6, value: String(customerName).trim() });
    }
    if (customerVat && String(customerVat).trim()) {
      tags.push({ id: 7, value: String(customerVat).trim() });
    }
  }

  let buffer = Buffer.alloc(0);
  for (const tag of tags) {
    const val = Buffer.from(tag.value.toString(), "utf8");
    const len = Buffer.from([val.length]);
    const id = Buffer.from([tag.id]);
    buffer = Buffer.concat([buffer, id, len, val]);
  }
  return buffer.toString("base64");
}

function formatInvoiceTimestamp(dateInput, createdAt) {
  try {
    let d;
    if (dateInput) {
      d = new Date(dateInput);
      if (createdAt && d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0) {
        const c = new Date(createdAt);
        if (!isNaN(c.getTime())) {
          d.setHours(c.getHours(), c.getMinutes(), c.getSeconds());
        }
      } else if (d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0) {
        const now = new Date();
        d.setHours(now.getHours(), now.getMinutes(), now.getSeconds());
      }
    } else if (createdAt) {
      d = new Date(createdAt);
    } else {
      d = new Date();
    }
    if (isNaN(d.getTime())) d = new Date();
    return d.toISOString();
  } catch (e) {
    return new Date().toISOString();
  }
}

function isOldQR(qrBase64) {
  if (!qrBase64 || typeof qrBase64 !== "string") return true;
  try {
    const buf = Buffer.from(qrBase64, "base64");
    const str = buf.toString("utf8");
    if (
      str.includes("300000000000003") ||
      str.includes("3000000000") ||
      str.includes("Abdelhafiz") ||
      str.includes("essa yousef")
    ) {
      return true;
    }
    if (!str.includes("310137521300003")) return true;
    if (
      !str.includes("مؤسسة عيسي يوسف العامر للتخليص الجمركي") &&
      !str.includes("مؤسسة عيسى يوسف العامر للتخليص الجمركي")
    ) {
      return true;
    }
    // اذا لم يحتوي على Tag 6 (بيانات العميل) يعتبر قديم ويحتاج تحديث
    if (!buf.includes(0x06)) return true;
    return false;
  } catch (e) {
    return true;
  }
}

const zatcaRoutes = require("./routes/zatca");
const taxRegisterRoutes = require("./routes/taxRegister");
const { reportSimplifiedInvoice } = require("./utils/zatcaService");
app.use("/api/zatca", zatcaRoutes);
app.use("/api/tax-register", taxRegisterRoutes);

// إنشاء المستخدم الافتراضي عند بدء التشغيل
const SEED_USER = {
  username: "admin",
  password: "100200300aa",
};

// التحقق من وجود المستخدم وإنشائه إذا لم يكن موجوداً
// SEED_USER check moved to warmUpDatabase

const userCache = require("./utils/UserCache");
const DataCache = require("./utils/DataCache");

// ---------- Auth ----------
app.post("/auth/login", async (req, res) => {
  const { username, password } = req.body;

  if (!username || !password) {
    return res
      .status(400)
      .json({ error: "Username and password are required" });
  }

  console.log("🔐 محاولة تسجيل دخول:", username);

  try {
    // 1. محاولة البحث في الذاكرة (سريع جداً)
    let user = userCache.getUser(username);

    // 2. إذا لم يوجد في الذاكرة، نبحث في قاعدة البيانات (احتياطي)
    if (!user) {
      console.log(
        "⚠️ المستخدم غير موجود في الكاش، جاري البحث في قاعدة البيانات...",
      );
      const result = await db.query("SELECT * FROM users WHERE username = $1", [
        username,
      ]);
      if (result.rows.length > 0) {
        user = result.rows[0];
        await userCache.refresh();
      }
    }

    if (user && user.password === password) {
      // حفظ معلومات المستخدم في الـ session
      req.session.userId = user.id;
      req.session.username = user.username;

      req.session.save((err) => {
        if (err) {
          console.error("❌ خطأ في حفظ session:", err.message);
          return res.status(500).json({ error: "Session save failed" });
        }
        console.log("✅ تم تسجيل الدخول بنجاح (Instant):", username);
        res.json({ success: true, username: user.username });
      });
    } else {
      console.log("❌ بيانات دخول خاطئة:", username);
      res.status(401).json({ error: "اسم المستخدم أو كلمة المرور غير صحيحة" });
    }
  } catch (err) {
    console.error("❌ خطأ في تسجيل الدخول:", err.message);
    res.status(500).json({ error: "حدث خطأ في النظام" });
  }
});

app.post("/auth/logout", (req, res) => {
  req.session.destroy();
  res.json({ success: true });
});

app.put("/auth/update-user", async (req, res) => {
  if (!req.session.userId)
    return res.status(401).json({ error: "Unauthorized" });
  const { username, password } = req.body;
  if (!username || !password)
    return res.status(400).json({ error: "Username and password required" });

  try {
    await db.query(
      "UPDATE users SET username = $1, password = $2 WHERE id = $3",
      [username, password, req.session.userId],
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Companies ----------
app.get("/api/companies", async (req, res) => {
  // 1. Try Cache First
  if (DataCache.isLoaded) {
    const cachedCompanies = DataCache.getCompanies();
    if (cachedCompanies.length > 0) {
      console.log(`🚀 Serving ${cachedCompanies.length} companies from Cache`);
      return res.json(cachedCompanies);
    }
  }

  // 2. Fallback to DB if Cache is empty or not loaded
  console.log("⚠️ Cache miss or empty, fetching companies directly from DB...");
  db.query("SELECT * FROM companies ORDER BY name", (err, result) => {
    if (err) {
      console.error("❌ Error fetching companies:", err.message);
      return res.status(500).json({ error: err.message });
    }
    res.json(result.rows);
  });
});

app.post("/api/companies", async (req, res) => {
  const { name, vat_number, contact_person, phone, address, bank_account } =
    req.body;
  try {
    const result = await db.query(
      "INSERT INTO companies (name, vat_number, contact_person, phone, address, bank_account) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
      [name, vat_number, contact_person, phone, address, bank_account],
    );
    const newId = result.rows[0].id;

    // Update Cache
    DataCache.addCompany({
      id: newId,
      name,
      vat_number,
      contact_person,
      phone,
      address,
      bank_account,
    });

    res.json({ id: newId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Invoices ----------
app.get("/api/invoices", async (req, res) => {
  const { startDate, endDate, companyId } = req.query;

  // 1. Try Cache First
  if (DataCache.isLoaded) {
    // Apply filters in memory
    const filtered = DataCache.getInvoices({ startDate, endDate, companyId });

    // Only return cache if it has data OR if we are filtering (maybe search result is truly empty)
    // But if no filters and cache is empty, we should double check DB
    const hasFilters = startDate || endDate || companyId;
    const allInvoices = DataCache.getInvoices();

    if (filtered.length > 0 || (hasFilters && allInvoices.length > 0)) {
      console.log(
        `🚀 Serving ${filtered.length} invoices from Cache. Filters: ${JSON.stringify({ startDate, endDate, companyId })}`,
      );
      return res.json(filtered);
    }
  }

  // 2. Fallback to DB
  let where = "1=1";
  const params = [];
  let paramCounter = 1;

  if (startDate) {
    where += ` AND i.date >= $${paramCounter++}`;
    params.push(startDate);
  }
  if (endDate) {
    where += ` AND i.date <= $${paramCounter++}`;
    params.push(endDate);
  }
  if (companyId) {
    where += ` AND i.company_id = $${paramCounter++}`;
    params.push(companyId);
  }

  const sql = `SELECT i.*, c.name as company_name FROM invoices i JOIN companies c ON i.company_id = c.id WHERE ${where} ORDER BY i.date DESC`;
  try {
    console.log(
      "⚠️ Cache missed requires DB fetch. Fetching invoices from DB...",
    );
    const result = await db.query(sql, params);
    console.log(`✅ Fetched ${result.rows.length} invoices from DB.`);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/companies/:id", async (req, res) => {
  const { name, vat_number, contact_person, phone, address, bank_account } =
    req.body;
  try {
    const result = await db.query(
      "UPDATE companies SET name = $1, vat_number = $2, contact_person = $3, phone = $4, address = $5, bank_account = $6 WHERE id = $7",
      [
        name,
        vat_number,
        contact_person,
        phone,
        address,
        bank_account,
        req.params.id,
      ],
    );
    DataCache.updateCompany(req.params.id, {
      name,
      vat_number,
      contact_person,
      phone,
      address,
      bank_account,
    });
    res.json({ changes: result.rowCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/companies/:id", async (req, res) => {
  try {
    const result = await db.query("DELETE FROM companies WHERE id = $1", [
      req.params.id,
    ]);
    DataCache.deleteCompany(req.params.id);
    res.json({ changes: result.rowCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/invoices", async (req, res) => {
  const {
    company_id,
    date,
    customs_office,
    shipment_type,
    notes,
    status,
    items,
  } = req.body;

  let total_before_tax = 0;
  let taxable_total = 0;
  let clearance_total = 0;

  if (items && Array.isArray(items)) {
    items.forEach((it) => {
      const line = it.quantity * it.unit_price;
      total_before_tax += line;
      if (it.taxable) taxable_total += line;
      if (it.category === "Clearance") clearance_total += line;
    });
  }

  const vat_amount = taxable_total * 0.15;
  const clearance_fee = clearance_total;
  const total_after_tax = total_before_tax + vat_amount;

  // جلب بيانات العميل (الاسم والرقم الضريبي) لتضمينها في الباركود
  let customerName = req.body.company_name || "";
  let customerVat = req.body.vat_number || "";
  if (company_id && (!customerName || !customerVat)) {
    try {
      const compRes = await db.query(
        "SELECT name, vat_number FROM companies WHERE id = $1",
        [company_id],
      );
      if (compRes.rows.length > 0) {
        customerName = customerName || compRes.rows[0].name || "";
        customerVat = customerVat || compRes.rows[0].vat_number || "";
      }
    } catch (e) {
      console.warn("Could not fetch customer details for QR:", e.message);
    }
  }

  const invoiceTimestamp = formatInvoiceTimestamp(date);
  const qrBase64 = generateZatcaTLV(
    "مؤسسة عيسي يوسف العامر للتخليص الجمركي",
    "310137521300003",
    invoiceTimestamp,
    total_after_tax.toFixed(2),
    vat_amount.toFixed(2),
    customerName,
    customerVat,
  );

  // استخدام client واحد من pool للمعاملة
  const client = await db.getClient();
  try {
    // Start transaction
    await client.query("BEGIN");

    const invoiceResult = await client.query(
      `INSERT INTO invoices (company_id, date, customs_office, shipment_type, notes, status, qr_code, total_before_tax, clearance_fee, vat_amount, total_after_tax)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [
        company_id,
        date,
        customs_office,
        shipment_type,
        notes,
        status,
        qrBase64,
        total_before_tax,
        clearance_fee,
        vat_amount,
        total_after_tax,
      ],
    );

    const invoiceId = invoiceResult.rows[0].id;

    if (items && Array.isArray(items)) {
      for (const it of items) {
        await client.query(
          `INSERT INTO invoice_items (invoice_id, description, category, quantity, unit_price, line_total, taxable) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [
            invoiceId,
            it.description,
            it.category,
            it.quantity,
            it.unit_price,
            it.quantity * it.unit_price,
            it.taxable ? 1 : 0,
          ],
        );
      }
    }

    await client.query("COMMIT");

    // Update Cache
    DataCache.addInvoice({
      id: invoiceId,
      company_id,
      date,
      customs_office,
      shipment_type,
      notes,
      status,
      qr_code: qrBase64,
      total_before_tax,
      clearance_fee,
      vat_amount,
      total_after_tax,
    });

    // Send to ZATCA automatically if Final
    let zatca_status = null;


    res.json({ id: invoiceId, qr_code: qrBase64, zatca_status });
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(500).json({ error: err.message });
  } finally {
    // إرجاع الـ client إلى الـ pool
    client.release();
  }
});

app.get("/api/invoices/:id", async (req, res) => {
  try {
    const invoiceRes = await db.query(
      `SELECT i.*, c.name as company_name, c.vat_number, c.address, c.phone FROM invoices i JOIN companies c ON i.company_id = c.id WHERE i.id = $1`,
      [req.params.id],
    );
    if (invoiceRes.rows.length === 0)
      return res.status(404).json({ error: "Invoice not found" });

    const invoice = invoiceRes.rows[0];
    const itemsRes = await db.query(
      "SELECT * FROM invoice_items WHERE invoice_id = $1",
      [req.params.id],
    );
    invoice.items = itemsRes.rows;

    // التأكد من أن الباركود يحتوي على المعلومات الصحيحة والمحدثة
    const invoiceTimestamp = formatInvoiceTimestamp(invoice.date, invoice.created_at);
    const expectedQR = generateZatcaTLV(
      "مؤسسة عيسي يوسف العامر للتخليص الجمركي",
      "310137521300003",
      invoiceTimestamp,
      parseFloat(invoice.total_after_tax || 0).toFixed(2),
      parseFloat(invoice.vat_amount || 0).toFixed(2),
      invoice.company_name || "",
      invoice.vat_number || "",
    );

    // إذا كان الباركود غير موجود أو يحتوي على بيانات قديمة/خاطئة يتم تحديثه
    if (!invoice.qr_code || isOldQR(invoice.qr_code)) {
      invoice.qr_code = expectedQR;
      db.query("UPDATE invoices SET qr_code = $1 WHERE id = $2", [expectedQR, invoice.id]).catch(() => {});
      DataCache.updateInvoice(invoice.id, { qr_code: expectedQR });
    }

    res.json(invoice);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/invoices/:id", async (req, res) => {
  try {
    await db.query("DELETE FROM invoices WHERE id = $1", [req.params.id]); // Cascade delete handles items

    // Update Cache
    DataCache.deleteInvoice(req.params.id);

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/invoices/:id", async (req, res) => {
  const {
    company_id,
    date,
    customs_office,
    shipment_type,
    notes,
    status,
    items,
  } = req.body;
  const invoiceId = req.params.id;

  // Calculate totals (same as POST)
  let total_before_tax = 0;
  let taxable_total = 0;
  let clearance_total = 0;

  if (items && Array.isArray(items)) {
    items.forEach((it) => {
      const line = it.quantity * it.unit_price;
      total_before_tax += line;
      if (it.taxable) taxable_total += line;
      if (it.category === "Clearance") clearance_total += line;
    });
  }

  const vat_amount = taxable_total * 0.15;
  const clearance_fee = clearance_total;
  const total_after_tax = total_before_tax + vat_amount;

  // جلب بيانات العميل (الاسم والرقم الضريبي) لتضمينها في الباركود
  let customerName = req.body.company_name || "";
  let customerVat = req.body.vat_number || "";
  if (company_id && (!customerName || !customerVat)) {
    try {
      const compRes = await db.query(
        "SELECT name, vat_number FROM companies WHERE id = $1",
        [company_id],
      );
      if (compRes.rows.length > 0) {
        customerName = customerName || compRes.rows[0].name || "";
        customerVat = customerVat || compRes.rows[0].vat_number || "";
      }
    } catch (e) {
      console.warn("Could not fetch customer details for QR:", e.message);
    }
  }

  const invoiceTimestamp = formatInvoiceTimestamp(date);
  const qrBase64 = generateZatcaTLV(
    "مؤسسة عيسي يوسف العامر للتخليص الجمركي",
    "310137521300003",
    invoiceTimestamp,
    total_after_tax.toFixed(2),
    vat_amount.toFixed(2),
    customerName,
    customerVat,
  );

  // استخدام client واحد من pool للمعاملة
  const client = await db.getClient();
  try {
    await client.query("BEGIN");
    await client.query(
      `UPDATE invoices SET company_id = $1, date = $2, customs_office = $3, shipment_type = $4, notes = $5, status = $6, total_before_tax = $7, clearance_fee = $8, vat_amount = $9, total_after_tax = $10, qr_code = $11 WHERE id = $12`,
      [
        company_id,
        date,
        customs_office,
        shipment_type,
        notes,
        status,
        total_before_tax,
        clearance_fee,
        vat_amount,
        total_after_tax,
        qrBase64,
        invoiceId,
      ],
    );

    // Replace items
    await client.query("DELETE FROM invoice_items WHERE invoice_id = $1", [
      invoiceId,
    ]);

    if (items && Array.isArray(items)) {
      for (const it of items) {
        await client.query(
          `INSERT INTO invoice_items (invoice_id, description, category, quantity, unit_price, line_total, taxable) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [
            invoiceId,
            it.description,
            it.category,
            it.quantity,
            it.unit_price,
            it.quantity * it.unit_price,
            it.taxable ? 1 : 0,
          ],
        );
      }
    }
    await client.query("COMMIT");

    // Update Cache
    DataCache.updateInvoice(invoiceId, {
      company_id,
      date,
      customs_office,
      shipment_type,
      notes,
      status,
      qr_code: qrBase64,
      total_before_tax,
      clearance_fee,
      vat_amount,
      total_after_tax,
    });

    res.json({ id: invoiceId, changes: 1, zatca_warning: status === 'Final' ? 'تحذير: الفاتورة المُعدَّلة لا تُرسل مجدداً للزكاة. الفواتير المُبلَّغ عنها نهائية وفق معايير ZATCA.' : null });
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(500).json({ error: err.message });
  } finally {
    // إرجاع الـ client إلى الـ pool
    client.release();
  }
});

// ---------- ZATCA Manual Action ----------
app.post("/api/invoices/:id/zatca", async (req, res) => {
  const invoiceId = req.params.id;
  try {
    const invoiceRes = await db.query("SELECT * FROM invoices WHERE id = $1", [invoiceId]);
    if (invoiceRes.rows.length === 0) return res.status(404).json({ success: false, message: "الفاتورة غير موجودة" });
    
    const invoice = invoiceRes.rows[0];
    
    // 1. تحقق من الحالة
    if (invoice.zatca_status === 'REPORTED' || invoice.zatca_status === 'CLEARED' || invoice.zatca_status === 'REPORTED_WITH_WARNINGS') {
      return res.status(400).json({ success: false, message: "تم الإرسال مسبقاً لهيئة الزكاة ولا يمكن إعادة الإرسال" });
    }

    if (invoice.status !== 'Final') {
      return res.status(400).json({ success: false, message: "يجب اعتماد الفاتورة (نهائي) قبل رفعها لهيئة الزكاة" });
    }

    // 2. تجميع البيانات
    const companyRes = await db.query("SELECT * FROM companies WHERE id = $1", [invoice.company_id]);
    const comp = companyRes.rows[0] || {};
    
    const itemsRes = await db.query("SELECT * FROM invoice_items WHERE invoice_id = $1", [invoiceId]);
    const items = itemsRes.rows;
    if (!items || items.length === 0) {
      return res.status(400).json({ success: false, message: "لا يمكن إرسال فاتورة بدون بنود" });
    }

    // 3. الإرسال المباشر عبر خدمة ZATCA
    const zatcaData = await reportSimplifiedInvoice({
      invoice: {
        id: `INV-${invoiceId}`,
        date: invoice.date,
        zatca_uuid: invoice.zatca_uuid || null,
        total_before_tax: invoice.total_before_tax,
        vat_amount: invoice.vat_amount,
        total_after_tax: invoice.total_after_tax,
        company_name: comp.name || 'عميل',
        company_vat: comp.vat_number || ''
      },
      items: items.map(it => ({
        description: it.description,
        quantity: it.quantity,
        unit_price: it.unit_price,
        taxable: it.taxable == 1 || it.taxable === true
      })),
      db
    });

    const zatca_status = zatcaData.success
      ? (zatcaData.status || 'REPORTED')
      : 'FAILED';
    const zatcaUuidToStore = zatcaData.uuid || invoice.zatca_uuid || null;
    const reportedAt = new Date().toISOString();
    
    // 4. تحديث القاعدة
    await db.query(
      "UPDATE invoices SET zatca_status = $1, zatca_reported_at = NOW(), zatca_response = $2, zatca_uuid = COALESCE($3, zatca_uuid) WHERE id = $4",
      [zatca_status, JSON.stringify(zatcaData), zatcaUuidToStore, invoiceId]
    );
    DataCache.updateInvoice(invoiceId, {
      zatca_status,
      zatca_reported_at: reportedAt,
      zatca_response: zatcaData,
      zatca_uuid: zatcaUuidToStore
    });

    if (zatcaData.success && (zatca_status === 'REPORTED' || zatca_status === 'CLEARED' || zatca_status === 'REPORTED_WITH_WARNINGS')) {
       return res.json({ success: true, message: "تم الإرسال بنجاح", zatca_status, uuid: zatcaUuidToStore });
    } else {
       const errorDetail = zatcaData.reasonMessage || zatcaData.error || "فشل الإرسال للزكاة";
       return res.status(zatcaData.httpStatus && zatcaData.httpStatus >= 400 ? zatcaData.httpStatus : 502).json({
         success: false,
         message: errorDetail,
         zatca_status,
         retryAfter: zatcaData.retryAfter || null,
         details: zatcaData
       });
    }

  } catch (err) {
    res.status(500).json({ success: false, message: "حدث خطأ داخلي", error: err.message });
  }
});

// ---------- Bonds ----------
app.get("/api/bonds", async (req, res) => {
  // 🚀 Speed: Read from Memory
  if (DataCache.isLoaded) {
    return res.json(DataCache.getBonds());
  }

  // Fallback
  try {
    const result = await db.query(
      `SELECT b.*, c.name as company_name FROM bonds b JOIN companies c ON b.company_id = c.id ORDER BY b.date DESC`,
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/bonds", async (req, res) => {
  const { company_id, type, amount, date, notes } = req.body;
  try {
    const result = await db.query(
      `INSERT INTO bonds (company_id, type, amount, date, notes) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [company_id, type, amount, date, notes],
    );

    // Update Cache
    DataCache.addBond({
      id: result.rows[0].id,
      company_id,
      type,
      amount,
      date,
      notes,
    });

    res.json({ id: result.rows[0].id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Dashboard ----------
app.get("/api/dashboard", async (req, res) => {
  const { startDate, endDate, companyId } = req.query;

  // 🚀 CACHE-FIRST STRATEGY (Ultra Performance)
  if (DataCache.isLoaded) {
    try {
      console.log("🚀 Calculating dashboard stats from Memory Cache...");
      let invoices = DataCache.getInvoices({ startDate, endDate, companyId });
      let companies = DataCache.getCompanies();

      // 🛡️ Defensive Check: Ensure we have arrays
      if (!Array.isArray(invoices)) invoices = [];
      if (!Array.isArray(companies)) companies = [];

      // 1. General Stats
      const total_invoices = invoices.length;
      const total_revenue = invoices.reduce(
        (sum, inv) => sum + (parseFloat(inv.total_after_tax) || 0),
        0,
      );
      const total_vat = invoices.reduce(
        (sum, inv) => sum + (parseFloat(inv.vat_amount) || 0),
        0,
      );
      const total_companies = companies.length;

      // 2. Monthly Revenue
      const monthlyMap = {};
      invoices.forEach((inv) => {
        // Fix: Handle Date objects from PG driver
        let dateStr;
        if (inv.date instanceof Date) {
          dateStr = inv.date.toISOString();
        } else {
          dateStr = String(inv.date);
        }
        const month = dateStr.substring(0, 7); // YYYY-MM
        monthlyMap[month] =
          (monthlyMap[month] || 0) + (parseFloat(inv.total_after_tax) || 0);
      });
      const monthly_revenue = Object.keys(monthlyMap)
        .sort()
        .slice(-6) // Last 6 months
        .map((month) => ({ month, revenue: monthlyMap[month] }));

      // 3. Company Revenue
      const companyMap = {};
      invoices.forEach((inv) => {
        let companyName = "Unknown";
        const comp = companies.find((c) => c.id == inv.company_id);
        if (comp) companyName = comp.name;

        if (!companyMap[companyName]) {
          companyMap[companyName] = {
            company_name: companyName,
            revenue: 0,
            invoice_count: 0,
          };
        }
        companyMap[companyName].revenue += parseFloat(inv.total_after_tax) || 0;
        companyMap[companyName].invoice_count++;
      });
      const company_revenue = Object.values(companyMap)
        .sort((a, b) => b.revenue - a.revenue)
        .slice(0, 10);

      return res.json({
        stats: { total_invoices, total_revenue, total_vat, total_companies },
        monthly_revenue,
        company_revenue,
      });
    } catch (memErr) {
      console.warn(
        "⚠️ Error calculating stats from cache, falling back to DB:",
        memErr.message,
      );
    }
  }

  // Fallback: Direct DB Query (Original Logic)
  let where = "1=1";
  const params = [];
  let paramCounter = 1;

  if (startDate) {
    where += ` AND i.date >= $${paramCounter++}`;
    params.push(startDate);
  }
  if (endDate) {
    where += ` AND i.date <= $${paramCounter++}`;
    params.push(endDate);
  }
  if (companyId) {
    where += ` AND i.company_id = $${paramCounter++}`;
    params.push(companyId);
  }

  try {
    console.log("⚠️ Fetching dashboard stats from DB (Cache Miss)...");
    const statsRes = await db.query(
      `SELECT COUNT(*) as total_invoices, SUM(total_after_tax) as total_revenue, SUM(vat_amount) as total_vat FROM invoices i WHERE ${where}`,
      params,
    );
    const companyCountRes = await db.query(
      "SELECT COUNT(*) as total_companies FROM companies",
    );

    const monthlyRes = await db.query(
      `SELECT to_char(i.date, 'YYYY-MM') as month, SUM(total_after_tax) as revenue FROM invoices i WHERE ${where} GROUP BY month ORDER BY month DESC LIMIT 6`,
      params,
    );

    const byCompanyRes = await db.query(
      `SELECT c.name as company_name, SUM(i.total_after_tax) as revenue, COUNT(i.id) as invoice_count FROM invoices i JOIN companies c ON i.company_id = c.id WHERE ${where} GROUP BY c.id, c.name ORDER BY revenue DESC LIMIT 10`,
      params,
    );

    res.json({
      stats: {
        total_invoices: statsRes.rows[0].total_invoices || 0,
        total_revenue: statsRes.rows[0].total_revenue || 0,
        total_vat: statsRes.rows[0].total_vat || 0,
        total_companies: companyCountRes.rows[0].total_companies || 0,
      },
      monthly_revenue: monthlyRes.rows.reverse(),
      company_revenue: byCompanyRes.rows,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Settings ----------
app.get("/api/settings", async (req, res) => {
  try {
    const result = await db.query("SELECT * FROM settings WHERE id = 1");
    res.json(result.rows[0] || {});
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/settings", async (req, res) => {
  const {
    company_name_ar,
    company_name_en,
    vat_number,
    bank_account,
    address,
    phone,
    email,
    logo_path,
    stamp_path,
  } = req.body;
  try {
    const result = await db.query(
      `UPDATE settings SET company_name_ar = $1, company_name_en = $2, vat_number = $3, bank_account = $4, address = $5, phone = $6, email = $7, logo_path = $8, stamp_path = $9 WHERE id = 1`,
      [
        company_name_ar,
        company_name_en,
        vat_number,
        bank_account,
        address,
        phone,
        email,
        logo_path,
        stamp_path,
      ],
    );
    res.json({ success: true, changes: result.rowCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Serve Frontend ----------
// Login page (public)
app.get("/login.html", (req, res) => {
  res.sendFile(path.join(__dirname, "../frontend/login.html"));
});

// Protected index.html - block direct access
app.get("/index.html", requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, "../frontend/index.html"));
});

// Protected root route
app.get("/", requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, "../frontend/index.html"));
});

// Catch all other frontend routes - require auth (using middleware instead of wildcard)
app.use((req, res, next) => {
  // Skip API routes
  if (req.path.startsWith("/api") || req.path.startsWith("/auth")) {
    return next();
  }
  // Skip public assets
  if (
    req.path.startsWith("/css") ||
    req.path.startsWith("/js") ||
    req.path.startsWith("/images") ||
    req.path.startsWith("/pic") ||
    req.path === "/login.html"
  ) {
    return next();
  }
  // Require auth for everything else
  if (!req.session || !req.session.userId) {
    return res.redirect("/login.html");
  }
  next();
});

// Simple Database Initialization (Blocking - Like Original)
async function initializeDatabase() {
  console.log("� Connecting to database...");

  // Keep trying until connected (simple infinite loop)
  while (true) {
    try {
      await db.query("SELECT 1");
      console.log("✅ Database connected");
      break;
    } catch (err) {
      console.log("💤 Database sleeping, retrying in 5s...");
      await new Promise((r) => setTimeout(r, 5000));
    }
  }

  // Load caches (blocking)
  await userCache.init();
  await DataCache.init();
  console.log("✅ Caches loaded");

  // Ensure admin user
  const result = await db.query("SELECT * FROM users WHERE username = $1", [
    SEED_USER.username,
  ]);
  if (result.rows.length === 0) {
    await db.query("INSERT INTO users (username, password) VALUES ($1, $2)", [
      SEED_USER.username,
      SEED_USER.password,
    ]);
  }

  // تحديث إعدادات المنشأة الافتراضية بالاسم والرقم الضريبي الصحيحين
  try {
    await db.query(`
      UPDATE settings 
      SET company_name_ar = 'مؤسسة عيسي يوسف العامر للتخليص الجمركي',
          company_name_en = 'Issa Yousuf Al Amer Customs Clearance',
          vat_number = '310137521300003'
      WHERE id = 1
    `);
  } catch (e) {
    console.warn("Settings update on startup:", e.message);
  }

  // تحديث الباركود لجميع الفواتير القديمة في قاعدة البيانات للتأكد من مطابقتها لكافة الحقول المطلوبة
  try {
    const oldInvoices = await db.query(`
      SELECT i.id, i.date, i.created_at, i.total_after_tax, i.vat_amount, i.qr_code,
             c.name as company_name, c.vat_number
      FROM invoices i
      LEFT JOIN companies c ON i.company_id = c.id
    `);
    for (const inv of oldInvoices.rows) {
      if (!inv.qr_code || isOldQR(inv.qr_code)) {
        const timestamp = formatInvoiceTimestamp(inv.date, inv.created_at);
        const fixedQR = generateZatcaTLV(
          "مؤسسة عيسي يوسف العامر للتخليص الجمركي",
          "310137521300003",
          timestamp,
          parseFloat(inv.total_after_tax || 0).toFixed(2),
          parseFloat(inv.vat_amount || 0).toFixed(2),
          inv.company_name || "",
          inv.vat_number || ""
        );
        await db.query("UPDATE invoices SET qr_code = $1 WHERE id = $2", [fixedQR, inv.id]);
        DataCache.updateInvoice(inv.id, { qr_code: fixedQR });
      }
    }
    console.log("✅ Verified and updated invoice QR codes");
  } catch (e) {
    console.warn("Old invoices QR verification on startup:", e.message);
  }
}

async function startServer() {
  const PORT =
    process.env.PORT || (process.env.NODE_ENV === "production" ? 10000 : 3100);

  // Initialize database FIRST (blocking)
  await initializeDatabase();

  // Then start server
  app.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT}`);
    console.log("✅ Everything ready!");
  });
}

startServer();
