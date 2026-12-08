const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { XMLDocument } = require('zatca-xml-js/lib/parser');
const signing = require('zatca-xml-js/lib/zatca/signing');
const zatcaService = require('../utils/zatcaService');

function findOpenSSL() {
    const candidates = [
        'openssl',
        'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'
    ];
    for (const cmd of candidates) {
        try {
            execFileSync(cmd, ['version'], { stdio: 'ignore' });
            return cmd;
        } catch (_) {
            // continue
        }
    }
    return null;
}

function generateTestEcdsaCredentials() {
    const openssl = findOpenSSL();
    assert.ok(openssl, 'OpenSSL must be available for signing tests');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zatca-test-'));
    const keyPath = path.join(tmpDir, 'key.pem');
    const certPath = path.join(tmpDir, 'cert.pem');
    try {
        execFileSync(openssl, ['ecparam', '-name', 'secp256k1', '-genkey', '-noout', '-out', keyPath], { stdio: 'ignore' });
        execFileSync(openssl, [
            'req', '-new', '-x509', '-key', keyPath, '-out', certPath,
            '-days', '30', '-subj', '/C=SA/O=Test Org/OU=Test Branch/CN=EGS-TEST'
        ], { stdio: 'ignore' });
        const privateKey = fs.readFileSync(keyPath, 'utf8');
        const certPem = fs.readFileSync(certPath, 'utf8');
        const binarySecurityToken = certPem
            .replace(/-----BEGIN CERTIFICATE-----/g, '')
            .replace(/-----END CERTIFICATE-----/g, '')
            .replace(/\r?\n/g, '')
            .trim();
        return { privateKey, binarySecurityToken, secret: 'test-secret' };
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

function decodeTlvQr(qrBase64) {
    const buf = Buffer.from(qrBase64, 'base64');
    const tags = {};
    let offset = 0;
    while (offset < buf.length) {
        const tag = buf[offset];
        const len = buf[offset + 1];
        const valueBuf = buf.subarray(offset + 2, offset + 2 + len);
        tags[tag] = tag <= 7 ? valueBuf.toString('utf8') : valueBuf;
        offset += 2 + len;
    }
    return tags;
}

test('calculateInvoiceAmounts uses exact decimal arithmetic and groups S + O categories', () => {
    const res = zatcaService.calculateInvoiceAmounts([
        { description: 'تخليص جمركي', quantity: 1, unit_price: '0.10', taxable: true },
        { description: 'تخليص إضافي', quantity: 1, unit_price: '0.20', taxable: true },
        { description: 'رسوم جمركية', quantity: 1, unit_price: 489, taxable: false },
        { description: 'حجز موعد', quantity: 2, unit_price: 50, taxable: false }
    ]);

    assert.equal(res.totalExclusive, '589.30');
    assert.equal(res.subtotals.S.taxableAmount, '0.30');
    assert.equal(res.subtotals.S.taxAmount, '0.05');
    assert.equal(res.subtotals.O.taxableAmount, '589.00');
    assert.equal(res.subtotals.O.taxAmount, '0.00');
    assert.equal(res.totalTax, '0.05');
    assert.equal(res.totalInclusive, '589.35');
});

test('calculateInvoiceAmounts rejects empty or zero-total invoices', () => {
    assert.throws(
        () => zatcaService.calculateInvoiceAmounts([]),
        { code: 'INVOICE_HAS_NO_ITEMS' }
    );
    assert.throws(
        () => zatcaService.calculateInvoiceAmounts([{ description: 'Free', quantity: 1, unit_price: 0, taxable: false }]),
        { code: 'INVALID_INVOICE_AMOUNT' }
    );
});

test('resolveUtcTimestamps avoids future timestamps across midnight KSA (+03:00) and UTC rollover', () => {
    // 2026-12-09 01:15:00 +03:00 == 2026-12-08 22:15:00Z
    const now = new Date('2026-12-08T22:15:00.000Z');
    const tsToday = zatcaService.resolveUtcTimestamps('2026-12-09', now);
    assert.equal(tsToday.issueDate, '2026-12-08');
    assert.equal(tsToday.issueTime, '22:15:00Z');
    assert.equal(tsToday.qrTimestamp, '2026-12-08T22:15:00Z');
    assert.equal(tsToday.signingTimestamp, '2026-12-08T22:15:00Z');

    // Past invoice date stays on its KSA calendar date
    const tsPast = zatcaService.resolveUtcTimestamps('2026-12-05', now);
    assert.equal(tsPast.issueDate, '2026-12-05');
    assert.equal(tsPast.issueTime, '22:15:00Z');
    assert.equal(tsPast.qrTimestamp, '2026-12-05T22:15:00Z');
});

test('buildAndSignSimplifiedInvoice produces clean UBL XML without BR-KSA-71, BR-KSA-24, BR-O-08, or QR timestamp mismatch', () => {
    const creds = generateTestEcdsaCredentials();
    const fixedNow = new Date('2026-12-08T16:30:45.000Z');

    const signed = zatcaService.buildAndSignSimplifiedInvoice({
        invoice: {
            id: 'INV-855',
            date: '2026-12-08',
            company_name: 'شركة أسماك دلمون & شركاه',
            company_vat: '312549841800003'
        },
        items: [
            { description: 'تخليص جمركي', quantity: 1, unit_price: 300, taxable: true },
            { description: 'رسوم جمركية', quantity: 1, unit_price: 489, taxable: false },
            { description: 'حجز موعد', quantity: 2, unit_price: 50, taxable: false }
        ],
        certificate: creds.binarySecurityToken,
        privateKey: creds.privateKey,
        icv: 621,
        pih: 'test-prev-hash==',
        now: fixedNow
    });

    // 1. Standard simplified InvoiceTypeCode 0200000 + buyer name present (no BR-KSA-71)
    assert.match(signed.signedXml, /<cbc:InvoiceTypeCode name="0200000">388<\/cbc:InvoiceTypeCode>/);
    assert.match(signed.signedXml, /<cbc:RegistrationName>شركة أسماك دلمون &amp; شركاه<\/cbc:RegistrationName>/);

    // 2. Unique UUID, sequential ICV, and chained PIH
    assert.ok(/^[0-9a-f-]{36}$/i.test(signed.uuid));
    assert.ok(signed.signedXml.includes(`<cbc:UUID>${signed.uuid}</cbc:UUID>`));
    assert.match(signed.signedXml, /<cbc:ID>ICV<\/cbc:ID>\s*<cbc:UUID>621<\/cbc:UUID>/);
    assert.ok(signed.signedXml.includes('test-prev-hash=='));

    // 3. Grouped TaxSubtotal (only 1 'S' and 1 'O', preventing BR-O-08) + VATEX-SA-OOS (preventing BR-KSA-24)
    const subtotalMatches = signed.signedXml.match(/<cac:TaxSubtotal>/g) || [];
    assert.equal(subtotalMatches.length, 2);
    assert.match(signed.signedXml, /<cbc:TaxExemptionReasonCode>VATEX-SA-OOS<\/cbc:TaxExemptionReasonCode>/);
    assert.match(signed.signedXml, /<cbc:TaxExemptionReason>Not subject to VAT<\/cbc:TaxExemptionReason>/);

    // 4. Exact UTC timestamp alignment across XML, XAdES SigningTime, and QR Tag 3
    assert.match(signed.signedXml, /<cbc:IssueDate>2026-12-08<\/cbc:IssueDate>/);
    assert.match(signed.signedXml, /<cbc:IssueTime>16:30:45Z<\/cbc:IssueTime>/);
    assert.match(signed.signedXml, /<xades:SigningTime>2026-12-08T16:30:45Z<\/xades:SigningTime>/);

    const qrTags = decodeTlvQr(signed.qr);
    assert.equal(qrTags[1], zatcaService.SELLER.nameAr);
    assert.equal(qrTags[2], zatcaService.SELLER.vatNumber);
    assert.equal(qrTags[3], '2026-12-08T16:30:45Z');
    assert.equal(qrTags[4], '934.00');
    assert.equal(qrTags[5], '45.00');
    assert.equal(qrTags[6], signed.invoiceHash);
    assert.ok(Buffer.isBuffer(qrTags[8]));
    assert.ok(Buffer.isBuffer(qrTags[9]));

    // 5. DigestValue in signature matches recomputed canonical invoice hash
    const recomputedHash = signing.getInvoiceHash(new XMLDocument(signed.signedXml));
    assert.equal(recomputedHash, signed.invoiceHash);
    assert.ok(signed.signedXml.includes(`<ds:DigestValue>${signed.invoiceHash}</ds:DigestValue>`));
});

test('postToZatcaWithRetry retries on 429 rate-limit and succeeds', async () => {
    let calls = 0;
    const sleeps = [];
    const mockHttp = {
        async post() {
            calls += 1;
            if (calls === 1) {
                const err = new Error('Too Many Requests');
                err.response = {
                    status: 429,
                    headers: { 'retry-after': '2' },
                    data: { error_code: 1015, retry_after: 2, title: 'Error 1015: You are being rate limited' }
                };
                throw err;
            }
            return { status: 200, data: { reportingStatus: 'REPORTED', validationResults: { errorMessages: [] } } };
        }
    };

    const res = await zatcaService.postToZatcaWithRetry(
        'https://example.test/report',
        { invoiceHash: 'h', uuid: 'u', invoice: 'b64' },
        { binarySecurityToken: 'MIIFake', secret: 'sec' },
        { 'Clearance-Status': '0' },
        {
            httpClient: mockHttp,
            sleepFn: async (ms) => { sleeps.push(ms); },
            minIntervalMs: 0,
            max429Retries: 1
        }
    );

    assert.equal(calls, 2);
    assert.equal(res.data.reportingStatus, 'REPORTED');
    assert.ok(sleeps.includes(3000));
});

test('normalizeZatcaError formats Cloudflare 429 and ZATCA validation errors clearly', () => {
    const err429 = new Error('Too Many Requests');
    err429.response = {
        status: 429,
        data: { error_code: 1015, retry_after: 30, title: 'Error 1015: You are being rate limited' }
    };
    const norm429 = zatcaService.normalizeZatcaError(err429);
    assert.equal(norm429.httpStatus, 429);
    assert.equal(norm429.reasonCode, 'CF_1015');
    assert.equal(norm429.retryAfter, 30);
    assert.match(norm429.reasonMessage, /429/);

    const err400 = new Error('Bad Request');
    err400.response = {
        status: 400,
        data: {
            validationResults: {
                errorMessages: [{ code: 'BR-KSA-32', message: 'Issue date cannot be in future' }]
            }
        }
    };
    const norm400 = zatcaService.normalizeZatcaError(err400);
    assert.equal(norm400.httpStatus, 400);
    assert.equal(norm400.reasonCode, 'BR-KSA-32');
    assert.equal(norm400.errorMessages.length, 1);

    const err403 = new Error('Forbidden');
    err403.response = {
        status: 403,
        data: '<html><head><title>Attention Required! | Cloudflare</title></head><body><h1>Sorry, you have been blocked</h1><span>Cloudflare Ray ID: <strong>a66d99ccd8692cf9</strong></span><span id="cf-footer-ip">74.220.48.67</span></body></html>'
    };
    const norm403 = zatcaService.normalizeZatcaError(err403);
    assert.equal(norm403.httpStatus, 403);
    assert.equal(norm403.reasonCode, 'CLOUDFLARE_BLOCKED');
    assert.equal(norm403.body.rayId, 'a66d99ccd8692cf9');
    assert.equal(norm403.body.blockedIp, '74.220.48.67');
    assert.match(norm403.reasonMessage, /74\.220\.48\.67/);
});

test('reportSimplifiedInvoice rejects HTTP 200 responses when reportingStatus is NOT_REPORTED or errorMessages exist', async () => {
    const creds = generateTestEcdsaCredentials();
    const mockHttp = {
        async post() {
            return {
                status: 200,
                data: {
                    reportingStatus: 'NOT_REPORTED',
                    validationResults: {
                        errorMessages: [{ code: 'BR-KSA-99', message: 'Invalid field' }],
                        warningMessages: []
                    }
                }
            };
        }
    };

    const result = await zatcaService.reportSimplifiedInvoice({
        invoice: { id: 'INV-900', date: '2026-12-08', company_name: 'Test' },
        items: [{ description: 'تخليص جمركي', quantity: 1, unit_price: 100, taxable: true }],
        creds,
        privateKey: creds.privateKey,
        options: {
            httpClient: mockHttp,
            sleepFn: async () => {},
            minIntervalMs: 0
        }
    });

    assert.equal(result.success, false);
    assert.equal(result.reasonCode, 'BR-KSA-99');
    assert.equal(result.status, 'FAILED');
});

test('getNextChainState increments ICV and chains PIH from previous reported invoice', async () => {
    const mockDb = {
        async query(sql) {
            if (sql.includes('COUNT(*)')) {
                return { rows: [{ cnt: 620 }] };
            }
            return { rows: [{ zatca_response: JSON.stringify({ xmlHash: 'prevHash123==', icv: 620 }) }] };
        }
    };

    const chain = await zatcaService.getNextChainState(mockDb);
    assert.equal(chain.icv, 621);
    assert.equal(chain.pih, 'prevHash123==');
});

test('inspectCertificateCapabilities detects simplified-only 0100 from ZATCA_RENDER_ENV.txt certificate', () => {
    const txt = fs.readFileSync(path.join(__dirname, '..', '..', 'ZATCA_RENDER_ENV.txt'), 'utf8');
    const tok = JSON.parse(txt.match(/\{"binarySecurityToken"[^\n]+/)[0]).binarySecurityToken;
    const caps = zatcaService.inspectCertificateCapabilities(tok);
    assert.equal(caps.invoiceType, '0100');
    assert.equal(caps.supportsSimplified, true);
    assert.equal(caps.supportsStandard, false);
});
