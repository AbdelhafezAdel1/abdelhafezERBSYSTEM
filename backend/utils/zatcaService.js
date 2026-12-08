const axios = require('axios');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Decimal = require('decimal.js');

const { XMLDocument } = require('zatca-xml-js/lib/parser');
const signing = require('zatca-xml-js/lib/zatca/signing');
const ublSignExtensionModule = require('zatca-xml-js/lib/zatca/templates/ubl_sign_extension_template');
const ublSignedPropsModule = require('zatca-xml-js/lib/zatca/templates/ubl_extension_signed_properties_template');

const ublSignExtension = ublSignExtensionModule.default || ublSignExtensionModule;
const ublSignedProps = ublSignedPropsModule.default || ublSignedPropsModule;
const { defaultUBLExtensionsSignedPropertiesForSigning } = ublSignedPropsModule;

const ZATCA_BASE_URL = process.env.ZATCA_BASE_URL || 'https://gw-fatoora.zatca.gov.sa/e-invoicing/core';
const GENESIS_PIH = 'NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2ExNDlkZGM=';

const SELLER = {
    vatNumber: '310137521300003',
    crnNumber: '7052683492',
    nameAr: 'مؤسسة عيسي يوسف العامر للتخليص الجمركي',
    city: 'Dammam',
    district: 'Ash Shifa',
    street: 'Prince Mohammed bin Fahd St',
    building: '0008',
    plotIdentification: '1234',
    postalCode: '32236',
    country: 'SA'
};

// Sequential outbound rate pacer to prevent Cloudflare Error 1015 bursts
let outboundQueue = Promise.resolve();
let lastOutboundAt = 0;

function defaultSleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeXml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function toMoneyDecimal(val) {
    return new Decimal(val || 0).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/**
 * Format a date input into a KSA (Asia/Riyadh) YYYY-MM-DD calendar date
 * without UTC back-shift bugs when node-pg parses DATE columns as local midnight.
 */
function extractKsaDateString(dateInput) {
    if (typeof dateInput === 'string') {
        const trimmed = dateInput.trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
            return trimmed;
        }
        const parsed = new Date(trimmed);
        if (!isNaN(parsed.getTime())) {
            return formatKsaDate(parsed);
        }
    }
    if (dateInput instanceof Date && !isNaN(dateInput.getTime())) {
        return formatKsaDate(dateInput);
    }
    return formatKsaDate(new Date());
}

function formatKsaDate(dateObj) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Riyadh',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(dateObj);
    const map = {};
    for (const p of parts) {
        map[p.type] = p.value;
    }
    return `${map.year}-${map.month}-${map.day}`;
}

/**
 * Resolve IssueDate (YYYY-MM-DD), IssueTime (HH:mm:ssZ), QR timestamp, and XAdES SigningTime
 * in strict UTC so XML IssueTime, QR Tag 3, and SigningTime match byte-for-byte.
 */
function resolveUtcTimestamps(invoiceDateInput, now = new Date()) {
    const nowUtcDate = now.toISOString().slice(0, 10);
    const nowUtcTime = now.toISOString().slice(11, 19);
    const todayKsa = formatKsaDate(now);
    const invoiceDateKsa = extractKsaDateString(invoiceDateInput);

    // If invoice date is today or later in KSA, clamp to current UTC instant so it is never in the future (BR-KSA-32).
    const issueDate = invoiceDateKsa >= todayKsa ? nowUtcDate : invoiceDateKsa;
    const issueTime = `${nowUtcTime}Z`;
    const qrTimestamp = `${issueDate}T${nowUtcTime}Z`;
    const signingTimestamp = `${nowUtcDate}T${nowUtcTime}Z`;

    return { issueDate, issueTime, qrTimestamp, signingTimestamp };
}

function getCredentials() {
    if (process.env.ZATCA_PRODUCTION_CSID) {
        try {
            const creds = JSON.parse(process.env.ZATCA_PRODUCTION_CSID);
            return creds;
        } catch (e) {
            console.error('❌ Error parsing ZATCA_PRODUCTION_CSID from ENV:', e.message);
        }
    }

    try {
        const prodPath = path.join(__dirname, '..', 'zatca-integration', 'certs', 'production_csid.json');
        if (fs.existsSync(prodPath)) {
            return JSON.parse(fs.readFileSync(prodPath, 'utf8'));
        }
    } catch (_) {
        // ignore fallback read errors
    }
    return null;
}

function getPrivateKey() {
    if (process.env.ZATCA_PRIVATE_KEY) {
        return process.env.ZATCA_PRIVATE_KEY.replace(/\\n/g, '\n');
    }
    const privateKeyPath = path.join(__dirname, '..', 'zatca-integration', 'certs', 'private-key.pem');
    if (fs.existsSync(privateKeyPath)) {
        return fs.readFileSync(privateKeyPath, 'utf8');
    }
    return null;
}

function inspectCertificateCapabilities(binarySecurityToken) {
    if (!binarySecurityToken) return { invoiceType: null, supportsSimplified: false, supportsStandard: false };
    try {
        const cleanBody = signing.cleanUpCertificateString(binarySecurityToken).replace(/\s+/g, '');
        const wrapped = `-----BEGIN CERTIFICATE-----\n${cleanBody.match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----`;
        const x509 = new crypto.X509Certificate(wrapped);
        const san = x509.subjectAltName || '';
        const titleMatch = san.match(/title=([01]{4})/);
        const invoiceType = titleMatch ? titleMatch[1] : null;
        return {
            invoiceType,
            supportsStandard: invoiceType ? invoiceType[0] === '1' : false,
            supportsSimplified: invoiceType ? invoiceType[1] === '1' : false,
            validTo: x509.validTo
        };
    } catch (_) {
        return { invoiceType: null, supportsSimplified: true, supportsStandard: false };
    }
}

function buildHeaders(creds) {
    const cleanToken = creds?.binarySecurityToken ? creds.binarySecurityToken.replace(/\s+/g, '').trim() : '';
    const cleanSecret = creds?.secret ? creds.secret.trim() : '';
    const base64Token = Buffer.from(cleanToken).toString('base64');
    const auth = 'Basic ' + Buffer.from(`${base64Token}:${cleanSecret}`).toString('base64');
    return {
        'Authorization': creds ? auth : 'Basic ' + Buffer.from('test:test').toString('base64'),
        'Accept': 'application/json',
        'Accept-Version': 'V2',
        'Accept-Language': 'en',
        'Content-Type': 'application/json'
    };
}

function getCredentialVariants(creds) {
    if (!creds || !creds.binarySecurityToken) return [];
    const variants = [{ ...creds, _variant: 'raw-token' }];
    try {
        const decoded = Buffer.from(creds.binarySecurityToken, 'base64').toString('utf8').trim();
        if (decoded && decoded.includes('BEGIN CERTIFICATE')) {
            const cleaned = decoded
                .replace(/-----BEGIN CERTIFICATE-----/g, '')
                .replace(/-----END CERTIFICATE-----/g, '')
                .replace(/\r?\n/g, '')
                .trim();
            if (cleaned && cleaned !== creds.binarySecurityToken) {
                variants.push({ ...creds, binarySecurityToken: cleaned, _variant: 'decoded-pem-token' });
            }
        } else if (decoded && /^MII[A-Za-z0-9+/=]+$/.test(decoded) && decoded !== creds.binarySecurityToken) {
            variants.push({ ...creds, binarySecurityToken: decoded, _variant: 'decoded-der-token' });
        }
    } catch (_) {
        // ignore base64 decode errors
    }
    return variants;
}

function extractRetryAfterSeconds(err) {
    const headerVal = err?.response?.headers?.['retry-after'];
    if (headerVal !== undefined && headerVal !== null) {
        const parsed = parseInt(String(headerVal), 10);
        if (!isNaN(parsed) && parsed >= 0) return parsed;
    }
    const bodyRetry = err?.response?.data?.retry_after;
    if (bodyRetry !== undefined && bodyRetry !== null) {
        const parsed = parseInt(String(bodyRetry), 10);
        if (!isNaN(parsed) && parsed >= 0) return parsed;
    }
    return null;
}

async function schedulePacedCall(fn, { minIntervalMs = 1800, sleepFn = defaultSleep } = {}) {
    const run = async () => {
        const elapsed = Date.now() - lastOutboundAt;
        if (lastOutboundAt > 0 && elapsed < minIntervalMs) {
            await sleepFn(minIntervalMs - elapsed);
        }
        try {
            return await fn();
        } finally {
            lastOutboundAt = Date.now();
        }
    };
    const next = outboundQueue.then(run, run);
    outboundQueue = next.catch(() => {});
    return next;
}

async function postToZatcaWithRetry(endpoint, payload, creds, extraHeaders = {}, options = {}) {
    const httpClient = options.httpClient || axios;
    const sleepFn = options.sleepFn || defaultSleep;
    const minIntervalMs = options.minIntervalMs ?? 1800;
    const timeoutMs = options.timeoutMs ?? 25000;
    // Do not automatically resend a rate-limited request. Surface Retry-After
    // to the caller so batch operations can stop instead of adding more load.
    const max429Retries = options.max429Retries ?? 0;
    const maxTransientRetries = options.maxTransientRetries ?? 2;
    const maxRetryAfterWaitMs = options.maxRetryAfterWaitMs ?? 35000;

    const variants = getCredentialVariants(creds);
    let lastError = null;

    for (const currentCreds of variants) {
        let rateLimitAttempts = 0;
        let transientAttempts = 0;

        while (true) {
            try {
                const headers = buildHeaders(currentCreds);
                const filteredHeaders = {
                    Authorization: headers.Authorization,
                    Accept: headers.Accept,
                    'Accept-Version': headers['Accept-Version'],
                    'Accept-Language': headers['Accept-Language'],
                    'Content-Type': headers['Content-Type']
                };
                if (extraHeaders['Clearance-Status'] !== undefined) {
                    filteredHeaders['Clearance-Status'] = extraHeaders['Clearance-Status'];
                }

                const response = await schedulePacedCall(
                    () => httpClient.post(endpoint, payload, { headers: filteredHeaders, timeout: timeoutMs }),
                    { minIntervalMs, sleepFn }
                );
                return response;
            } catch (err) {
                const status = err.response?.status;

                if (status === 401) {
                    lastError = err;
                    break; // Try next credential variant
                }

                if (status === 429 && rateLimitAttempts < max429Retries) {
                    rateLimitAttempts += 1;
                    const retryAfterSec = extractRetryAfterSeconds(err);
                    const waitMs = retryAfterSec !== null
                        ? Math.min((retryAfterSec + 1) * 1000, maxRetryAfterWaitMs)
                        : Math.min(4000 * Math.pow(2, rateLimitAttempts - 1), maxRetryAfterWaitMs);
                    console.warn(`⏳ ZATCA rate-limited (429). Waiting ${waitMs}ms before retry ${rateLimitAttempts}/${max429Retries}...`);
                    await sleepFn(waitMs);
                    continue;
                }

                const isTransientStatus = status === 502 || status === 503 || status === 504;
                const isTransientNet = !err.response && ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND'].includes(err.code);
                if ((isTransientStatus || isTransientNet) && transientAttempts < maxTransientRetries) {
                    transientAttempts += 1;
                    const waitMs = 1500 * Math.pow(2, transientAttempts - 1);
                    console.warn(`⏳ ZATCA transient error (${status || err.code}). Retrying in ${waitMs}ms (${transientAttempts}/${maxTransientRetries})...`);
                    await sleepFn(waitMs);
                    continue;
                }

                throw err;
            }
        }
    }

    throw lastError || new Error('ZATCA authentication failed');
}

function extractCloudflareBlockInfo(body) {
    if (typeof body !== 'string') return null;
    const isCfBlock =
        body.includes('Attention Required! | Cloudflare') ||
        body.includes('Sorry, you have been blocked') ||
        body.includes('cf-error-details');
    if (!isCfBlock) return null;

    const rayMatch = body.match(/Cloudflare Ray ID:\s*<strong[^>]*>([^<]+)<\/strong>/i);
    const ipMatch = body.match(/id="cf-footer-ip"[^>]*>([^<]+)<\/span>/i);
    return {
        cloudflareBlocked: true,
        rayId: rayMatch ? rayMatch[1].trim() : null,
        blockedIp: ipMatch ? ipMatch[1].trim() : null
    };
}

function normalizeZatcaError(err) {
    const rawBody = err.response?.data;
    const httpStatus = err.response?.status || 500;
    const retryAfter = httpStatus === 429 ? (extractRetryAfterSeconds(err) ?? 30) : null;

    const cfBlock = extractCloudflareBlockInfo(rawBody);
    if (cfBlock) {
        const ipPart = cfBlock.blockedIp ? ` على IP الخادم (${cfBlock.blockedIp})` : '';
        const rayPart = cfBlock.rayId ? ` — Ray ID: ${cfBlock.rayId}` : '';
        return {
            httpStatus,
            reasonCode: 'CLOUDFLARE_BLOCKED',
            reasonMessage: `تم حظر الاتصال من جدار حماية Cloudflare لبوابة الهيئة (${httpStatus})${ipPart}${rayPart}. هذا حظر من طرف Cloudflare/الهيئة وليس من بيانات الفاتورة.`,
            retryAfter,
            errorMessages: [],
            warningMessages: [],
            body: cfBlock
        };
    }

    const body = rawBody;
    const validationErrors = Array.isArray(body?.validationResults?.errorMessages)
        ? body.validationResults.errorMessages
        : [];
    const warningMessages = Array.isArray(body?.validationResults?.warningMessages)
        ? body.validationResults.warningMessages
        : [];
    const firstValidationError = validationErrors[0] || null;
    const firstArrayError = Array.isArray(body?.errors) && body.errors.length > 0 ? body.errors[0] : null;

    let reasonCode =
        firstValidationError?.code ||
        firstArrayError?.code ||
        (body?.error_code ? `CF_${body.error_code}` : null) ||
        body?.code ||
        body?.errorCategory ||
        body?.errorCode ||
        (httpStatus === 429 ? 'RATE_LIMITED' : 'UNKNOWN_ERROR');

    let reasonMessage =
        firstValidationError?.message ||
        firstArrayError?.message ||
        body?.detail ||
        body?.title ||
        body?.message ||
        body?.errorMessage ||
        err.response?.statusText ||
        err.message ||
        'Unknown ZATCA error';

    if (httpStatus === 429) {
        reasonMessage = `تم تجاوز حد الطلبات المؤقت من خادم الهيئة (429). يرجى الانتظار ${retryAfter} ثانية ثم إعادة المحاولة.`;
    } else if (httpStatus === 401) {
        reasonMessage = `فشل المصادقة مع هيئة الزكاة (401) — تحقق من تطابق شهادة الإنتاج والمفتاح الخاص.`;
    }

    return {
        httpStatus,
        reasonCode,
        reasonMessage,
        retryAfter,
        errorMessages: validationErrors,
        warningMessages,
        body
    };
}

/**
 * Compute normalized line items and grouped VAT subtotals using exact decimal arithmetic.
 */
function calculateInvoiceAmounts(items) {
    const validItems = (items || []).filter((it) => {
        const qty = new Decimal(it?.quantity ?? 0);
        const price = new Decimal(it?.unit_price ?? 0);
        return qty.gt(0) && price.gte(0);
    });

    if (validItems.length === 0) {
        const err = new Error('لا يمكن إرسال فاتورة بدون بنود صالحة');
        err.code = 'INVOICE_HAS_NO_ITEMS';
        err.httpStatus = 400;
        throw err;
    }

    let totalExclusive = new Decimal(0);
    let taxableSubtotalS = new Decimal(0);
    let nonTaxableSubtotalO = new Decimal(0);
    let hasTaxableLines = false;
    let hasNonTaxableLines = false;

    const computedLines = validItems.map((it, idx) => {
        const qty = new Decimal(it.quantity);
        const unitPrice = new Decimal(it.unit_price);
        const isTaxable = it.taxable === true || it.taxable === 1 || it.taxable === '1';
        const lineNet = qty.mul(unitPrice).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        const lineTax = isTaxable
            ? lineNet.mul('0.15').toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
            : new Decimal(0);
        const lineGross = lineNet.plus(lineTax).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

        totalExclusive = totalExclusive.plus(lineNet);
        if (isTaxable) {
            hasTaxableLines = true;
            taxableSubtotalS = taxableSubtotalS.plus(lineNet);
        } else {
            hasNonTaxableLines = true;
            nonTaxableSubtotalO = nonTaxableSubtotalO.plus(lineNet);
        }

        return {
            id: String(idx + 1),
            name: String(it.description || `Item ${idx + 1}`).trim() || `Item ${idx + 1}`,
            quantity: qty.toString(),
            unitPrice: unitPrice.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
            lineNet: lineNet.toFixed(2),
            lineTax: lineTax.toFixed(2),
            lineGross: lineGross.toFixed(2),
            isTaxable
        };
    });

    if (totalExclusive.lte(0)) {
        const err = new Error('إجمالي الفاتورة يجب أن يكون أكبر من صفر');
        err.code = 'INVALID_INVOICE_AMOUNT';
        err.httpStatus = 400;
        throw err;
    }

    const taxTotalS = hasTaxableLines
        ? taxableSubtotalS.mul('0.15').toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
        : new Decimal(0);
    const totalTax = taxTotalS.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const totalInclusive = totalExclusive.plus(totalTax).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

    return {
        lines: computedLines,
        totalExclusive: totalExclusive.toFixed(2),
        totalTax: totalTax.toFixed(2),
        totalInclusive: totalInclusive.toFixed(2),
        subtotals: {
            S: hasTaxableLines ? { taxableAmount: taxableSubtotalS.toFixed(2), taxAmount: taxTotalS.toFixed(2) } : null,
            O: hasNonTaxableLines ? { taxableAmount: nonTaxableSubtotalO.toFixed(2), taxAmount: '0.00' } : null
        }
    };
}

function buildSimplifiedTaxCategoryXml(isTaxable) {
    if (isTaxable) {
        return `<cac:ClassifiedTaxCategory>
                <cbc:ID>S</cbc:ID>
                <cbc:Percent>15.00</cbc:Percent>
                <cac:TaxScheme>
                    <cbc:ID>VAT</cbc:ID>
                </cac:TaxScheme>
            </cac:ClassifiedTaxCategory>`;
    }
    return `<cac:ClassifiedTaxCategory>
                <cbc:ID>O</cbc:ID>
                <cbc:Percent>0.00</cbc:Percent>
                <cbc:TaxExemptionReasonCode>VATEX-SA-OOS</cbc:TaxExemptionReasonCode>
                <cbc:TaxExemptionReason>Not subject to VAT</cbc:TaxExemptionReason>
                <cac:TaxScheme>
                    <cbc:ID>VAT</cbc:ID>
                </cac:TaxScheme>
            </cac:ClassifiedTaxCategory>`;
}

function buildTaxSubtotalsXml(subtotals) {
    const blocks = [];
    if (subtotals.S) {
        blocks.push(`<cac:TaxSubtotal>
            <cbc:TaxableAmount currencyID="SAR">${subtotals.S.taxableAmount}</cbc:TaxableAmount>
            <cbc:TaxAmount currencyID="SAR">${subtotals.S.taxAmount}</cbc:TaxAmount>
            <cac:TaxCategory>
                <cbc:ID schemeAgencyID="6" schemeID="UN/ECE 5305">S</cbc:ID>
                <cbc:Percent>15.00</cbc:Percent>
                <cac:TaxScheme>
                    <cbc:ID schemeAgencyID="6" schemeID="UN/ECE 5153">VAT</cbc:ID>
                </cac:TaxScheme>
            </cac:TaxCategory>
        </cac:TaxSubtotal>`);
    }
    if (subtotals.O) {
        blocks.push(`<cac:TaxSubtotal>
            <cbc:TaxableAmount currencyID="SAR">${subtotals.O.taxableAmount}</cbc:TaxableAmount>
            <cbc:TaxAmount currencyID="SAR">${subtotals.O.taxAmount}</cbc:TaxAmount>
            <cac:TaxCategory>
                <cbc:ID schemeAgencyID="6" schemeID="UN/ECE 5305">O</cbc:ID>
                <cbc:Percent>0.00</cbc:Percent>
                <cbc:TaxExemptionReasonCode>VATEX-SA-OOS</cbc:TaxExemptionReasonCode>
                <cbc:TaxExemptionReason>Not subject to VAT</cbc:TaxExemptionReason>
                <cac:TaxScheme>
                    <cbc:ID schemeAgencyID="6" schemeID="UN/ECE 5153">VAT</cbc:ID>
                </cac:TaxScheme>
            </cac:TaxCategory>
        </cac:TaxSubtotal>`);
    }
    return blocks.join('\n        ');
}

function buildPhase2Qr({
    sellerName,
    vatNumber,
    qrTimestamp,
    totalInclusive,
    totalTax,
    invoiceHash,
    digitalSignature,
    publicKey,
    certificateSignature
}) {
    const tags = [
        Buffer.from(sellerName, 'utf8'),
        Buffer.from(vatNumber, 'utf8'),
        Buffer.from(qrTimestamp, 'utf8'),
        Buffer.from(String(totalInclusive), 'utf8'),
        Buffer.from(String(totalTax), 'utf8'),
        Buffer.from(invoiceHash, 'utf8'),
        Buffer.from(digitalSignature, 'utf8'),
        Buffer.from(publicKey),
        Buffer.from(certificateSignature)
    ];

    const tlvChunks = tags.map((valBuf, index) => {
        const tagId = index + 1;
        return Buffer.concat([Buffer.from([tagId, valBuf.byteLength]), valBuf]);
    });

    return Buffer.concat(tlvChunks).toString('base64');
}

function applySignedPropertiesIndentationFix(signedXml) {
    const parts = signedXml.split('<ds:Object>');
    if (parts.length < 2) return signedXml;
    const innerParts = parts[1].split('</ds:Object>');
    if (innerParts.length < 2) return signedXml;

    let signedPropsLines = innerParts[0].split('\n');
    const fixedLines = signedPropsLines.map((line) => line.slice(4));
    signedPropsLines = signedPropsLines.slice(0, signedPropsLines.length - 1);
    const trimmedFixedLines = fixedLines.slice(0, fixedLines.length - 1);

    return signedXml.replace(signedPropsLines.join('\n'), trimmedFixedLines.join('\n'));
}

function buildAndSignSimplifiedInvoice({
    invoice,
    items,
    certificate,
    privateKey,
    icv = 1,
    pih = GENESIS_PIH,
    invoiceUuid,
    now = new Date()
}) {
    if (!certificate || !privateKey) {
        throw new Error('Production CSID أو المفتاح الخاص غير متوفر');
    }

    const amounts = calculateInvoiceAmounts(items);
    const { issueDate, issueTime, qrTimestamp, signingTimestamp } = resolveUtcTimestamps(invoice.date, now);
    const uuid = invoiceUuid || invoice.zatca_uuid || crypto.randomUUID();
    const invoiceSerial = String(invoice.id || `INV-${icv}`);
    const customerName = String(invoice.company_name || '').trim();

    const customerPartyXml = customerName
        ? `<cac:AccountingCustomerParty>
        <cac:Party>
            <cac:PartyLegalEntity>
                <cbc:RegistrationName>${escapeXml(customerName)}</cbc:RegistrationName>
            </cac:PartyLegalEntity>
        </cac:Party>
    </cac:AccountingCustomerParty>`
        : `<cac:AccountingCustomerParty></cac:AccountingCustomerParty>`;

    const linesXml = amounts.lines.map((line) => `    <cac:InvoiceLine>
        <cbc:ID>${escapeXml(line.id)}</cbc:ID>
        <cbc:InvoicedQuantity unitCode="PCE">${escapeXml(line.quantity)}</cbc:InvoicedQuantity>
        <cbc:LineExtensionAmount currencyID="SAR">${line.lineNet}</cbc:LineExtensionAmount>
        <cac:TaxTotal>
            <cbc:TaxAmount currencyID="SAR">${line.lineTax}</cbc:TaxAmount>
            <cbc:RoundingAmount currencyID="SAR">${line.lineGross}</cbc:RoundingAmount>
        </cac:TaxTotal>
        <cac:Item>
            <cbc:Name>${escapeXml(line.name)}</cbc:Name>
            ${buildSimplifiedTaxCategoryXml(line.isTaxable)}
        </cac:Item>
        <cac:Price>
            <cbc:PriceAmount currencyID="SAR">${line.unitPrice}</cbc:PriceAmount>
        </cac:Price>
    </cac:InvoiceLine>`).join('\n');

    const unsignedTemplate = `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2" xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2"><ext:UBLExtensions>SET_UBL_EXTENSIONS_STRING</ext:UBLExtensions>
    <cbc:ProfileID>reporting:1.0</cbc:ProfileID>
    <cbc:ID>${escapeXml(invoiceSerial)}</cbc:ID>
    <cbc:UUID>${escapeXml(uuid)}</cbc:UUID>
    <cbc:IssueDate>${issueDate}</cbc:IssueDate>
    <cbc:IssueTime>${issueTime}</cbc:IssueTime>
    <cbc:InvoiceTypeCode name="0200000">388</cbc:InvoiceTypeCode>
    <cbc:DocumentCurrencyCode>SAR</cbc:DocumentCurrencyCode>
    <cbc:TaxCurrencyCode>SAR</cbc:TaxCurrencyCode>
    <cac:AdditionalDocumentReference>
        <cbc:ID>ICV</cbc:ID>
        <cbc:UUID>${Number(icv) || 1}</cbc:UUID>
    </cac:AdditionalDocumentReference>
    <cac:AdditionalDocumentReference>
        <cbc:ID>PIH</cbc:ID>
        <cac:Attachment>
            <cbc:EmbeddedDocumentBinaryObject mimeCode="text/plain">${escapeXml(pih)}</cbc:EmbeddedDocumentBinaryObject>
        </cac:Attachment>
    </cac:AdditionalDocumentReference>
    <cac:AdditionalDocumentReference>
        <cbc:ID>QR</cbc:ID>
        <cac:Attachment>
            <cbc:EmbeddedDocumentBinaryObject mimeCode="text/plain">SET_QR_CODE_DATA</cbc:EmbeddedDocumentBinaryObject>
        </cac:Attachment>
    </cac:AdditionalDocumentReference>
    <cac:Signature>
        <cbc:ID>urn:oasis:names:specification:ubl:signature:Invoice</cbc:ID>
        <cbc:SignatureMethod>urn:oasis:names:specification:ubl:dsig:enveloped:xades</cbc:SignatureMethod>
    </cac:Signature>
    <cac:AccountingSupplierParty>
        <cac:Party>
            <cac:PartyIdentification>
                <cbc:ID schemeID="CRN">${SELLER.crnNumber}</cbc:ID>
            </cac:PartyIdentification>
            <cac:PostalAddress>
                <cbc:StreetName>${SELLER.street}</cbc:StreetName>
                <cbc:BuildingNumber>${SELLER.building}</cbc:BuildingNumber>
                <cbc:PlotIdentification>${SELLER.plotIdentification}</cbc:PlotIdentification>
                <cbc:CitySubdivisionName>${SELLER.district}</cbc:CitySubdivisionName>
                <cbc:CityName>${SELLER.city}</cbc:CityName>
                <cbc:PostalZone>${SELLER.postalCode}</cbc:PostalZone>
                <cac:Country>
                    <cbc:IdentificationCode>${SELLER.country}</cbc:IdentificationCode>
                </cac:Country>
            </cac:PostalAddress>
            <cac:PartyTaxScheme>
                <cbc:CompanyID>${SELLER.vatNumber}</cbc:CompanyID>
                <cac:TaxScheme>
                    <cbc:ID>VAT</cbc:ID>
                </cac:TaxScheme>
            </cac:PartyTaxScheme>
            <cac:PartyLegalEntity>
                <cbc:RegistrationName>${SELLER.nameAr}</cbc:RegistrationName>
            </cac:PartyLegalEntity>
        </cac:Party>
    </cac:AccountingSupplierParty>
    ${customerPartyXml}
    <cac:TaxTotal>
        <cbc:TaxAmount currencyID="SAR">${amounts.totalTax}</cbc:TaxAmount>
        ${buildTaxSubtotalsXml(amounts.subtotals)}
    </cac:TaxTotal>
    <cac:TaxTotal>
        <cbc:TaxAmount currencyID="SAR">${amounts.totalTax}</cbc:TaxAmount>
    </cac:TaxTotal>
    <cac:LegalMonetaryTotal>
        <cbc:LineExtensionAmount currencyID="SAR">${amounts.totalExclusive}</cbc:LineExtensionAmount>
        <cbc:TaxExclusiveAmount currencyID="SAR">${amounts.totalExclusive}</cbc:TaxExclusiveAmount>
        <cbc:TaxInclusiveAmount currencyID="SAR">${amounts.totalInclusive}</cbc:TaxInclusiveAmount>
        <cbc:AllowanceTotalAmount currencyID="SAR">0</cbc:AllowanceTotalAmount>
        <cbc:PrepaidAmount currencyID="SAR">0</cbc:PrepaidAmount>
        <cbc:PayableAmount currencyID="SAR">${amounts.totalInclusive}</cbc:PayableAmount>
    </cac:LegalMonetaryTotal>
${linesXml}
</Invoice>`;

    const xmlDoc = new XMLDocument(unsignedTemplate);
    const invoiceHash = signing.getInvoiceHash(xmlDoc);
    const certInfo = signing.getCertificateInfo(certificate);
    const digitalSignature = signing.createInvoiceDigitalSignature(invoiceHash, privateKey);

    const qr = buildPhase2Qr({
        sellerName: SELLER.nameAr,
        vatNumber: SELLER.vatNumber,
        qrTimestamp,
        totalInclusive: amounts.totalInclusive,
        totalTax: amounts.totalTax,
        invoiceHash,
        digitalSignature,
        publicKey: certInfo.public_key,
        certificateSignature: certInfo.signature
    });

    const signedPropsParams = {
        sign_timestamp: signingTimestamp,
        certificate_hash: certInfo.hash,
        certificate_issuer: certInfo.issuer,
        certificate_serial_number: certInfo.serial_number
    };

    const signedPropsForSigning = defaultUBLExtensionsSignedPropertiesForSigning(signedPropsParams);
    const signedPropsAfterSigning = ublSignedProps(signedPropsParams);

    const signedPropsHex = crypto
        .createHash('sha256')
        .update(Buffer.from(signedPropsForSigning))
        .digest('hex');
    const signedPropsHash = Buffer.from(signedPropsHex).toString('base64');

    const ublExtensionXml = ublSignExtension(
        invoiceHash,
        signedPropsHash,
        digitalSignature,
        signing.cleanUpCertificateString(certificate),
        signedPropsAfterSigning
    );

    let populatedXmlStr = xmlDoc.toString({ no_header: false });
    populatedXmlStr = populatedXmlStr.replace('SET_UBL_EXTENSIONS_STRING', ublExtensionXml);
    populatedXmlStr = populatedXmlStr.replace('SET_QR_CODE_DATA', qr);

    const finalDoc = new XMLDocument(populatedXmlStr);
    let signedXml = finalDoc.toString({ no_header: false });
    signedXml = applySignedPropertiesIndentationFix(signedXml);

    return {
        signedXml,
        invoiceHash,
        qr,
        uuid,
        icv: Number(icv) || 1,
        pih,
        amounts
    };
}

async function getNextChainState(db) {
    if (!db || typeof db.query !== 'function') {
        return { icv: 1, pih: GENESIS_PIH };
    }

    try {
        const countRes = await db.query(
            `SELECT COUNT(*)::int AS cnt
             FROM invoices
             WHERE UPPER(COALESCE(zatca_status, '')) IN ('REPORTED', 'CLEARED', 'REPORTED_WITH_WARNINGS')`
        );
        const reportedCount = Number(countRes.rows?.[0]?.cnt || 0);

        const lastRes = await db.query(
            `SELECT zatca_response
             FROM invoices
             WHERE UPPER(COALESCE(zatca_status, '')) IN ('REPORTED', 'CLEARED', 'REPORTED_WITH_WARNINGS')
               AND zatca_response IS NOT NULL
             ORDER BY zatca_reported_at DESC NULLS LAST, id DESC
             LIMIT 1`
        );

        let lastPih = GENESIS_PIH;
        let lastIcv = reportedCount;

        if (lastRes.rows?.length > 0) {
            const rawResp = lastRes.rows[0].zatca_response;
            const parsed = typeof rawResp === 'string' ? JSON.parse(rawResp) : rawResp;
            if (parsed?.xmlHash && typeof parsed.xmlHash === 'string') {
                lastPih = parsed.xmlHash;
            }
            if (parsed?.icv && Number.isInteger(Number(parsed.icv))) {
                lastIcv = Math.max(lastIcv, Number(parsed.icv));
            }
        }

        return {
            icv: lastIcv + 1,
            pih: lastPih
        };
    } catch (e) {
        console.warn('⚠️ Could not query ZATCA chain state, using fallback:', e.message);
        return { icv: 1, pih: GENESIS_PIH };
    }
}

async function reportSimplifiedInvoice({
    invoice,
    items,
    db = null,
    creds = null,
    privateKey = null,
    options = {}
}) {
    const resolvedCreds = creds || getCredentials();
    if (!resolvedCreds || !resolvedCreds.binarySecurityToken || !resolvedCreds.secret) {
        return {
            success: false,
            httpStatus: 503,
            type: 'reporting',
            reasonCode: 'MISSING_PRODUCTION_CSID',
            reasonMessage: 'Production CSID غير متوفر',
            error: 'Production CSID غير متوفر'
        };
    }

    const resolvedKey = privateKey || getPrivateKey();
    if (!resolvedKey) {
        return {
            success: false,
            httpStatus: 503,
            type: 'reporting',
            reasonCode: 'MISSING_PRIVATE_KEY',
            reasonMessage: 'ملف المفتاح الخاص غير موجود',
            error: 'ملف المفتاح الخاص غير موجود'
        };
    }

    let signedUuid = invoice.zatca_uuid || invoice.uuid || null;
    try {
        const chain = (invoice.icv && invoice.pih)
            ? { icv: Number(invoice.icv), pih: invoice.pih }
            : await getNextChainState(db);

        const signed = buildAndSignSimplifiedInvoice({
            invoice,
            items,
            certificate: resolvedCreds.binarySecurityToken,
            privateKey: resolvedKey,
            icv: chain.icv,
            pih: chain.pih,
            invoiceUuid: signedUuid,
            now: options.now || new Date()
        });
        signedUuid = signed.uuid;

        const response = await postToZatcaWithRetry(
            `${ZATCA_BASE_URL}/invoices/reporting/single`,
            {
                invoiceHash: signed.invoiceHash,
                uuid: signed.uuid,
                invoice: Buffer.from(signed.signedXml).toString('base64')
            },
            resolvedCreds,
            { 'Clearance-Status': '0' },
            options
        );

        const result = response.data || {};
        const errorMessages = result.validationResults?.errorMessages || [];
        const warningMessages = result.validationResults?.warningMessages || [];
        const reportingStatus = result.reportingStatus || 'REPORTED';
        const isAccepted =
            errorMessages.length === 0 &&
            reportingStatus !== 'NOT_REPORTED' &&
            (reportingStatus === 'REPORTED' || reportingStatus === 'REPORTED_WITH_WARNINGS');

        if (!isAccepted) {
            const firstErr = errorMessages[0];
            return {
                success: false,
                httpStatus: 400,
                invoiceId: invoice.id,
                uuid: signed.uuid,
                icv: signed.icv,
                pih: signed.pih,
                mode: 'production',
                type: 'reporting',
                status: 'FAILED',
                reportingStatus,
                xmlHash: signed.invoiceHash,
                qrCode: signed.qr,
                reasonCode: firstErr?.code || 'ZATCA_VALIDATION_FAILED',
                reasonMessage: firstErr?.message || `تم رفض الفاتورة من هيئة الزكاة (${reportingStatus})`,
                errorMessages,
                warningMessages,
                validationResults: result.validationResults,
                rawResponse: result
            };
        }

        const finalStatus = warningMessages.length > 0 && reportingStatus === 'REPORTED'
            ? 'REPORTED'
            : reportingStatus;

        return {
            success: true,
            httpStatus: 200,
            invoiceId: invoice.id,
            uuid: signed.uuid,
            icv: signed.icv,
            pih: signed.pih,
            mode: 'production',
            type: 'reporting',
            status: finalStatus,
            xmlHash: signed.invoiceHash,
            qrCode: signed.qr,
            validationResults: result.validationResults,
            rawResponse: result
        };
    } catch (err) {
        if (err.code === 'INVOICE_HAS_NO_ITEMS' || err.code === 'INVALID_INVOICE_AMOUNT') {
            return {
                success: false,
                httpStatus: 400,
                type: 'reporting',
                reasonCode: err.code,
                reasonMessage: err.message
            };
        }
        const zErr = normalizeZatcaError(err);
        return {
            success: false,
            type: 'reporting',
            uuid: signedUuid,
            ...zErr
        };
    }
}

module.exports = {
    ZATCA_BASE_URL,
    GENESIS_PIH,
    SELLER,
    escapeXml,
    toMoneyDecimal,
    extractKsaDateString,
    resolveUtcTimestamps,
    getCredentials,
    getPrivateKey,
    inspectCertificateCapabilities,
    buildHeaders,
    getCredentialVariants,
    postToZatcaWithRetry,
    normalizeZatcaError,
    calculateInvoiceAmounts,
    buildAndSignSimplifiedInvoice,
    getNextChainState,
    reportSimplifiedInvoice
};
