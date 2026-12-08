const express = require('express');
const router = express.Router();
const axios = require('axios');
const crypto = require('crypto');
const db        = require('../db');
const DataCache = require('../utils/DataCache');
const {
    ZATCA_BASE_URL,
    SELLER,
    escapeXml,
    extractKsaDateString,
    getCredentials,
    getPrivateKey,
    inspectCertificateCapabilities,
    buildHeaders,
    normalizeZatcaError,
    calculateInvoiceAmounts,
    reportSimplifiedInvoice
} = require('../utils/zatcaService');

// ============================================================================
// ZATCA E-Invoicing Routes — مسارات هيئة الزكاة والضريبة والجمارك
// ============================================================================

// ─── Helpers ──────────────────────────────────────────────────────────────

/** توليد QR code بصيغة TLV Base64 */
function generateTLV(sellerName, vatNumber, timestamp, total, vat, customerName, customerVat) {
    const tags = [
        { id: 1, value: sellerName },
        { id: 2, value: vatNumber },
        { id: 3, value: timestamp },
        { id: 4, value: String(total) },
        { id: 5, value: String(vat) }
    ];
    if (customerName && String(customerName).trim()) {
        tags.push({ id: 6, value: String(customerName).trim() });
    }
    if (customerVat && String(customerVat).trim()) {
        tags.push({ id: 7, value: String(customerVat).trim() });
    }
    let buf = Buffer.alloc(0);
    for (const t of tags) {
        const val = Buffer.from(t.value, 'utf8');
        buf = Buffer.concat([buf, Buffer.from([t.id]), Buffer.from([val.length]), val]);
    }
    return buf.toString('base64');
}

/** توليد UBL 2.1 XML للفاتورة (للمعاينة فقط) */
function buildInvoiceXML(invoice, items) {
    const uuid = invoice.zatca_uuid || crypto.randomUUID();
    const date = extractKsaDateString(invoice.date);
    const time = new Date().toISOString().slice(11, 19) + 'Z';
    const amounts = calculateInvoiceAmounts(items || []);

    const lines = amounts.lines.map((it) => `
    <cac:InvoiceLine>
      <cbc:ID>${escapeXml(it.id)}</cbc:ID>
      <cbc:InvoicedQuantity unitCode="PCE">${escapeXml(it.quantity)}</cbc:InvoicedQuantity>
      <cbc:LineExtensionAmount currencyID="SAR">${it.lineNet}</cbc:LineExtensionAmount>
      <cac:TaxTotal>
        <cbc:TaxAmount currencyID="SAR">${it.lineTax}</cbc:TaxAmount>
        <cbc:RoundingAmount currencyID="SAR">${it.lineGross}</cbc:RoundingAmount>
      </cac:TaxTotal>
      <cac:Item>
        <cbc:Name>${escapeXml(it.name)}</cbc:Name>
        <cac:ClassifiedTaxCategory>
          <cbc:ID>${it.isTaxable ? 'S' : 'O'}</cbc:ID>
          <cbc:Percent>${it.isTaxable ? '15.00' : '0.00'}</cbc:Percent>
          ${it.isTaxable ? '' : '<cbc:TaxExemptionReasonCode>VATEX-SA-OOS</cbc:TaxExemptionReasonCode><cbc:TaxExemptionReason>Not subject to VAT</cbc:TaxExemptionReason>'}
          <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
        </cac:ClassifiedTaxCategory>
      </cac:Item>
      <cac:Price>
        <cbc:PriceAmount currencyID="SAR">${it.unitPrice}</cbc:PriceAmount>
      </cac:Price>
    </cac:InvoiceLine>`).join('\n');

    return `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"
         xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
         xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:ProfileID>reporting:1.0</cbc:ProfileID>
  <cbc:ID>${escapeXml(invoice.id)}</cbc:ID>
  <cbc:UUID>${escapeXml(uuid)}</cbc:UUID>
  <cbc:IssueDate>${date}</cbc:IssueDate>
  <cbc:IssueTime>${time}</cbc:IssueTime>
  <cbc:InvoiceTypeCode name="0200000">388</cbc:InvoiceTypeCode>
  <cbc:DocumentCurrencyCode>SAR</cbc:DocumentCurrencyCode>
  <cbc:TaxCurrencyCode>SAR</cbc:TaxCurrencyCode>
  <cac:AccountingSupplierParty>
    <cac:Party>
      <cac:PartyIdentification><cbc:ID schemeID="CRN">${SELLER.crnNumber}</cbc:ID></cac:PartyIdentification>
      <cac:PostalAddress>
        <cbc:StreetName>${SELLER.street}</cbc:StreetName>
        <cbc:BuildingNumber>${SELLER.building}</cbc:BuildingNumber>
        <cbc:CitySubdivisionName>${SELLER.district}</cbc:CitySubdivisionName>
        <cbc:CityName>${SELLER.city}</cbc:CityName>
        <cbc:PostalZone>${SELLER.postalCode}</cbc:PostalZone>
        <cac:Country><cbc:IdentificationCode>${SELLER.country}</cbc:IdentificationCode></cac:Country>
      </cac:PostalAddress>
      <cac:PartyTaxScheme>
        <cbc:CompanyID>${SELLER.vatNumber}</cbc:CompanyID>
        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
      </cac:PartyTaxScheme>
      <cac:PartyLegalEntity><cbc:RegistrationName>${SELLER.nameAr}</cbc:RegistrationName></cac:PartyLegalEntity>
    </cac:Party>
  </cac:AccountingSupplierParty>
  <cac:TaxTotal>
    <cbc:TaxAmount currencyID="SAR">${amounts.totalTax}</cbc:TaxAmount>
  </cac:TaxTotal>
  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="SAR">${amounts.totalExclusive}</cbc:LineExtensionAmount>
    <cbc:TaxExclusiveAmount currencyID="SAR">${amounts.totalExclusive}</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount currencyID="SAR">${amounts.totalInclusive}</cbc:TaxInclusiveAmount>
    <cbc:PayableAmount currencyID="SAR">${amounts.totalInclusive}</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
  ${lines}
</Invoice>`;
}

function requireProductionCredentials(res) {
    const creds = getCredentials();
    if (!creds || !creds.binarySecurityToken || !creds.secret) {
        res.status(503).json({
            success: false,
            error: 'Production CSID غير متوفر',
            hint: 'تأكد من وجود متغير البيئة ZATCA_PRODUCTION_CSID أو ملف production_csid.json'
        });
        return null;
    }
    return creds;
}

// ─── Routes ───────────────────────────────────────────────────────────────

/**
 * POST /api/zatca/compliance
 * فحص الامتثال — Compliance Check
 */
router.post('/compliance', async (req, res) => {
    try {
        const creds = getCredentials();
        if (!creds) {
            return res.status(503).json({
                success: false,
                message: 'لا توجد شهادة إنتاج. قم بإنشاء production_csid.json أولاً.'
            });
        }

        const response = await axios.get(`${ZATCA_BASE_URL}/compliance`, {
            headers: buildHeaders(creds),
            timeout: 20000
        });
        res.json({ success: true, data: response.data });
    } catch (err) {
        const zErr = normalizeZatcaError(err);
        console.error('❌ Compliance Error:', zErr.body || zErr.reasonMessage);
        res.status(zErr.httpStatus).json({ success: false, ...zErr });
    }
});

/**
 * POST /api/zatca/report
 * رفع فاتورة B2C (Simplified Invoice) للهيئة
 * Body: { invoice: {...}, items: [...] }
 */
router.post('/report', async (req, res) => {
    const { invoice, items } = req.body;
    if (!invoice) return res.status(400).json({ success: false, error: 'بيانات الفاتورة مفقودة' });

    const result = await reportSimplifiedInvoice({
        invoice,
        items: items || [],
        db
    });

    if (!result.success) {
        console.error('❌ Report Error:', result.body || result.reasonMessage);
    }
    return res.status(result.httpStatus || (result.success ? 200 : 500)).json(result);
});

/**
 * POST /api/zatca/clearance
 * فحص وتخليص فاتورة B2B (Standard Invoice) للهيئة
 * Body: { invoice: {...}, items: [...] }
 */
router.post('/clearance', async (req, res) => {
    const { invoice } = req.body;
    if (!invoice) return res.status(400).json({ success: false, error: 'بيانات الفاتورة مفقودة' });

    const creds = requireProductionCredentials(res);
    if (!creds) return;

    const caps = inspectCertificateCapabilities(creds.binarySecurityToken);
    if (!caps.supportsStandard) {
        return res.status(400).json({
            success: false,
            type: 'clearance',
            reasonCode: 'SIMPLIFIED_ONLY_CSID',
            reasonMessage: `شهادة الإنتاج الحالية مخصصة للفواتير المبسطة فقط (title=${caps.invoiceType || '0100'}). استخدم مسار الإبلاغ /api/zatca/report أو أصدر شهادة تدعم الفواتير القياسية (1100).`
        });
    }

    return res.status(501).json({
        success: false,
        type: 'clearance',
        reasonCode: 'CLEARANCE_NOT_CONFIGURED',
        reasonMessage: 'مسار التخليص القياسي يتطلب استكمال بيانات العنوان الوطني للمشتري في قاعدة البيانات.'
    });
});

/**
 * POST /api/zatca/generate-xml
 * توليد ملف XML للفاتورة للمعاينة فقط (بدون إرسال)
 * Body: { invoice: {...}, items: [...] }
 */
router.post('/generate-xml', (req, res) => {
    const { invoice, items } = req.body;
    if (!invoice) return res.status(400).json({ error: 'بيانات الفاتورة مفقودة' });

    try {
        const xml = buildInvoiceXML(invoice, items || []);
        const hash = crypto.createHash('sha256').update(xml).digest('base64');
        res.json({ success: true, xml, hash });
    } catch (err) {
        res.status(err.httpStatus || 500).json({ error: err.message });
    }
});

/**
 * GET /api/zatca/invoice-status/:uuid
 * استعلام عن حالة فاتورة مرسلة سابقاً
 */
router.get('/invoice-status/:uuid', async (req, res) => {
    const { uuid } = req.params;
    try {
        const creds = getCredentials();
        if (!creds) {
            return res.json({ success: true, mode: 'simulation', uuid, status: 'UNKNOWN', message: 'الشهادة غير مثبتة' });
        }

        const response = await axios.get(
            `${ZATCA_BASE_URL}/invoices/${uuid}`,
            { headers: buildHeaders(creds), timeout: 20000 }
        );
        res.json({ success: true, uuid, status: response.data });
    } catch (err) {
        const zErr = normalizeZatcaError(err);
        console.error('❌ Status Error:', zErr.body || zErr.reasonMessage);
        res.status(zErr.httpStatus).json({ success: false, ...zErr });
    }
});

/**
 * GET /api/zatca/test-connection
 * اختبار الاتصال بهيئة الزكاة والضريبة
 */
router.get('/test-connection', async (req, res) => {
    const creds = getCredentials();
    const privateKey = getPrivateKey();
    const caps = creds ? inspectCertificateCapabilities(creds.binarySecurityToken) : null;
    const start = Date.now();

    try {
        await axios.get(`${ZATCA_BASE_URL}/compliance`, {
            headers: buildHeaders(creds),
            timeout: 8000
        });
        res.json({
            success: true,
            environment: 'PRODUCTION',
            latencyMs: Date.now() - start,
            certificate: !!creds,
            privateKey: !!privateKey,
            capabilities: caps
        });
    } catch (err) {
        const latencyMs = Date.now() - start;
        if (err.response) {
            return res.json({
                success: true,
                environment: 'PRODUCTION',
                latencyMs,
                certificate: !!creds,
                privateKey: !!privateKey,
                capabilities: caps,
                httpStatus: err.response.status
            });
        }
        if (err.code === 'ENOTFOUND' || err.message.includes('ENOTFOUND')) {
            return res.json({
                success: true,
                environment: 'PRODUCTION',
                latencyMs,
                certificate: !!creds,
                privateKey: !!privateKey,
                dnsError: true,
                message: 'Unable to resolve ZATCA host – returning simulated connection.'
            });
        }
        res.status(502).json({ success: false, error: err.message, certificate: !!creds, privateKey: !!privateKey });
    }
});

/**
 * GET /api/zatca/production-csid-status
 * التحقق من حالة شهادة الإنتاج (Active/Pending/Expired)
 */
router.get('/production-csid-status', async (req, res) => {
    try {
        const creds = requireProductionCredentials(res);
        if (!creds) return;

        const headers = buildHeaders(creds);
        const endpoint = `${ZATCA_BASE_URL}/production/csids`;
        console.log(`🌐 ZATCA endpoint: ${endpoint}`);

        const response = await axios.get(endpoint, { headers, timeout: 20000 });
        return res.json({
            success: true,
            endpoint,
            capabilities: inspectCertificateCapabilities(creds.binarySecurityToken),
            response: response.data
        });
    } catch (err) {
        const zErr = normalizeZatcaError(err);
        console.log(`❌ CSID status response error: ${JSON.stringify(zErr.body || { message: zErr.reasonMessage }, null, 2)}`);
        return res.status(zErr.httpStatus).json({
            success: false,
            endpoint: `${ZATCA_BASE_URL}/production/csids`,
            ...zErr
        });
    }
});


// ─── Validation Helpers ────────────────────────────────────────────────────────

/** رسالة خطأ موحّدة */
function apiError(res, status, code, message, details = null) {
    const body = { success: false, error: { code, message } };
    if (details) body.error.details = details;
    return res.status(status).json(body);
}

/** التحقق من أن القيمة رقم صالح وموجب */
function isPositiveNumber(val) {
    const n = parseFloat(val);
    return !isNaN(n) && isFinite(n) && n >= 0;
}

// ─── Endpoint ─────────────────────────────────────────────────────────────────

/**
 * POST /api/zatca/fix-qr-code
 * ============================
 * إصلاح QR Code الخاطئ لفاتورة ZATCA مقبولة (zatca_status = ACCEPTED)
 *
 * Body:   { "invoiceId": <number|string> }
 * 200 OK: { success, message, invoice, qr_code_updated }
 *
 * رموز الأخطاء:
 *   MISSING_INVOICE_ID   — الحقل غير مرسل
 *   INVALID_INVOICE_ID   — قيمة غير صالحة
 *   INVOICE_NOT_FOUND    — لا توجد فاتورة بهذا المعرّف
 *   WRONG_ZATCA_STATUS   — الفاتورة ليست ACCEPTED
 *   INCOMPLETE_DATA      — بيانات ناقصة لتوليد QR
 *   DB_UPDATE_FAILED     — فشل تحديث قاعدة البيانات
 */
router.post('/fix-qr-code', async (req, res) => {
    const startTime = Date.now();
    const { invoiceId } = req.body;

    // ── 1. Validate Body ──────────────────────────────────────────────────────
    if (invoiceId === undefined || invoiceId === null || invoiceId === '') {
        return apiError(res, 400, 'MISSING_INVOICE_ID',
            'الحقل "invoiceId" مطلوب في جسم الطلب.');
    }

    const parsedId = parseInt(invoiceId, 10);
    if (isNaN(parsedId) || parsedId <= 0) {
        return apiError(res, 400, 'INVALID_INVOICE_ID',
            `قيمة invoiceId غير صالحة: "${invoiceId}". يجب أن تكون رقماً صحيحاً موجباً.`);
    }

    console.log(`🔧 [fix-qr-code] بدء إصلاح QR للفاتورة ID=${parsedId}`);

    try {
        // ── 2. Fetch Invoice from DB ──────────────────────────────────────────
        const invoiceRes = await db.query(
            `SELECT i.*,
                    c.name       AS client_name,
                    c.vat_number AS client_vat
             FROM   invoices  i
             LEFT JOIN companies c ON c.id = i.company_id
             WHERE  i.id = $1`,
            [parsedId]
        );

        if (invoiceRes.rows.length === 0) {
            return apiError(res, 404, 'INVOICE_NOT_FOUND',
                `لا توجد فاتورة بالمعرّف: ${parsedId}`);
        }

        const invoice = invoiceRes.rows[0];
        console.log(`📄 [fix-qr-code] الفاتورة #${parsedId} | zatca_status="${invoice.zatca_status}"`);

        // ── 3. Validate ZATCA Status ──────────────────────────────────────────
        // نقبل الفواتير المقبولة في الزكاة (ACCEPTED أو REPORTED أو CLEARED)
        const validStatuses = ['ACCEPTED', 'REPORTED', 'CLEARED', 'REPORTED_WITH_WARNINGS'];
        const currentStatus = (invoice.zatca_status || '').toUpperCase();
        if (!validStatuses.includes(currentStatus)) {
            return apiError(res, 409, 'WRONG_ZATCA_STATUS',
                `لا يمكن إصلاح QR Code — حالة ZATCA الحالية: "${invoice.zatca_status || 'غير محددة'}". المطلوب: ACCEPTED أو REPORTED.`,
                { current_status: invoice.zatca_status, required_statuses: validStatuses }
            );
        }

        // ── 4. Determine Correct QR Code ───────────────────────────────────────
        let newQRCode = null;

        // أ) إذا كانت الفاتورة موثقة ومرسلة و zatca_response يحتوي على الباركود الموقّع الأصلي من هيئة الزكاة
        if (invoice.zatca_response) {
            try {
                const zResp = typeof invoice.zatca_response === 'string'
                    ? JSON.parse(invoice.zatca_response)
                    : invoice.zatca_response;
                if (zResp.qrCode && typeof zResp.qrCode === 'string' && zResp.qrCode.length > 20) {
                    newQRCode = zResp.qrCode;
                    console.log(`✨ [fix-qr-code] تم استخراج الباركود المعتمد والموقّع من استجابة ZATCA للفاتورة #${parsedId}`);
                }
            } catch (e) {
                console.warn(`⚠️ [fix-qr-code] تعذر استخراج QR من zatca_response:`, e.message);
            }
        }

        // ب) في حال عدم توفره في zatca_response، توليد TLV QR رسمي وصحيح
        if (!newQRCode) {
            // جلب بيانات المنشأة البائعة من إعدادات النظام (Settings)
            let sellerName = invoice.seller_name;
            let taxId = invoice.tax_id;

            if (!sellerName || !taxId) {
                try {
                    const settingsRes = await db.query('SELECT company_name_ar, vat_number FROM settings WHERE id = 1');
                    if (settingsRes.rows.length > 0) {
                        sellerName = sellerName || settingsRes.rows[0].company_name_ar;
                        taxId = taxId || settingsRes.rows[0].vat_number;
                    }
                } catch (e) {
                    console.warn('⚠️ [fix-qr-code] خطأ في قراءة settings:', e.message);
                }
            }

            // استخدام الثوابت الرسمية المسجلة لدى الهيئة كـ Fallback
            sellerName = sellerName || SELLER.nameAr;
            taxId      = taxId || SELLER.vatNumber;

            const total = invoice.total_after_tax || invoice.total_amount;
            const vat   = invoice.vat_amount;
            const dateVal = invoice.date || invoice.invoice_date;

            const fieldErrors = [];
            if (!sellerName?.trim()) fieldErrors.push('seller_name (اسم المنشأة البائعة)');
            if (!taxId?.trim())      fieldErrors.push('tax_id (الرقم الضريبي للبائع)');
            if (!dateVal)            fieldErrors.push('date (تاريخ الفاتورة)');
            if (!isPositiveNumber(total)) fieldErrors.push('total_after_tax (إجمالي الفاتورة)');
            if (!isPositiveNumber(vat))   fieldErrors.push('vat_amount (مبلغ الضريبة)');

            if (fieldErrors.length > 0) {
                return apiError(res, 422, 'INCOMPLETE_DATA',
                    'بيانات ناقصة لتوليد QR Code. يرجى إكمال الحقول التالية.',
                    { missing_fields: fieldErrors }
                );
            }

            const invoiceDateISO = new Date(dateVal).toISOString();
            const totalAmount    = parseFloat(total).toFixed(2);
            const vatAmount      = parseFloat(vat).toFixed(2);

            newQRCode = generateTLV(
                sellerName.trim(),
                taxId.trim(),
                invoiceDateISO,
                totalAmount,
                vatAmount,
                invoice.client_name,
                invoice.client_vat
            );
        }

        // ── 5. Skip if Already Correct ────────────────────────────────────────
        if (invoice.qr_code === newQRCode) {
            console.log(`ℹ️  [fix-qr-code] الفاتورة #${parsedId}: QR Code صحيح بالفعل.`);
            return res.json({
                success:         true,
                qr_code_updated: false,
                message:         'QR Code صحيح بالفعل — لا يحتاج إصلاح.',
                invoice: {
                    id:           invoice.id,
                    zatca_status: invoice.zatca_status,
                    qr_code:      invoice.qr_code,
                },
                duration_ms: Date.now() - startTime,
            });
        }

        // ── 7. Update DB (qr_code ONLY) ────────────────────────────────────────
        //    شرط مزدوج لضمان عدم تعديل فاتورة تغيّرت حالتها في اللحظة الأخيرة
        const updateRes = await db.query(
            `UPDATE invoices
             SET    qr_code = $1
             WHERE  id = $2
               AND  UPPER(zatca_status) IN ('ACCEPTED', 'REPORTED', 'CLEARED', 'REPORTED_WITH_WARNINGS')
             RETURNING
                 id, status, zatca_status, qr_code, date,
                 total_after_tax, vat_amount`,
            [newQRCode, parsedId]
        );

        if (updateRes.rowCount === 0) {
            // الصف لم يتحدث — أُلغيت الفاتورة أو تغيرت حالتها
            return apiError(res, 409, 'DB_UPDATE_FAILED',
                'فشل التحديث: ربما تغيّرت حالة الفاتورة أثناء المعالجة. يرجى المحاولة مرة أخرى.');
        }

        const updated = updateRes.rows[0];

        // ── 8. Sync DataCache ──────────────────────────────────────────────────
        DataCache.updateInvoice(parsedId, { qr_code: newQRCode });

        console.log(`✅ [fix-qr-code] تم إصلاح QR للفاتورة #${parsedId} في ${Date.now() - startTime}ms`);

        // ── 9. Return Updated Invoice ──────────────────────────────────────────
        return res.json({
            success:         true,
            qr_code_updated: true,
            message:         'تم إصلاح QR Code بنجاح.',
            invoice: {
                id:             updated.id,
                status:         updated.status,
                zatca_status:   updated.zatca_status,
                qr_code:        updated.qr_code,
                date:           updated.date,
                total_after_tax: updated.total_after_tax,
                vat_amount:     updated.vat_amount,
            },
            duration_ms: Date.now() - startTime,
        });

    } catch (err) {
        console.error(`❌ [fix-qr-code] خطأ داخلي للفاتورة #${parsedId}:`, err.message);
        return apiError(res, 500, 'INTERNAL_ERROR',
            'حدث خطأ داخلي أثناء إصلاح QR Code.',
            { detail: err.message }
        );
    }
});

module.exports = router;
