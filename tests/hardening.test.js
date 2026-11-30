const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { createServer } = require('../server.js');
const engine = require('../js/audit-engine.js');

async function startServer() {
    const server = createServer({ dbPath: ':memory:' });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    return { server, port, baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise(resolve => server.close(resolve)) };
}

function rawRequest(port, target) {
    return new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1', () => {
            socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
        });
        let data = '';
        socket.setEncoding('utf8');
        socket.on('data', chunk => { data += chunk; });
        socket.on('end', () => resolve(data));
        socket.on('error', reject);
    });
}

function cookieValue(setCookie, name) {
    const entry = setCookie.find(value => value.startsWith(name + '='));
    return entry ? entry.split(';')[0] : '';
}

test('una URL que el parser HTTP acepta pero URL rechaza responde 400 y el servidor sigue vivo', async () => {
    const app = await startServer();
    try {
        for (const target of ['//[', '//[::1', '//a:b@[']) {
            const reply = await rawRequest(app.port, target);
            assert.match(reply, /^HTTP\/1\.1 400 /, target);
            assert.match(reply, /BAD_REQUEST/);
        }
        const health = await fetch(app.baseUrl + '/api/health');
        assert.equal(health.status, 200);
    } finally {
        await app.close();
    }
});

test('reviewUnits y el motor local procesan entradas patológicas del tamaño máximo en tiempo lineal', () => {
    const size = engine.MAX_GEMINI_CHARS;
    const inputs = [
        '1. AB' + ' '.repeat(size) + 'x',
        '1. AB' + ' \t'.repeat(size / 2) + 'x\n',
        ('1. AB' + ' '.repeat(3000) + 'x\n').repeat(Math.floor(size / 3006)),
        '1. A/—-'.repeat(Math.floor(size / 7)) + 'x'
    ];
    for (const input of inputs) {
        let started = Date.now();
        engine.reviewUnits(input);
        assert.ok(Date.now() - started < 200, 'reviewUnits tardó ' + (Date.now() - started) + ' ms');
        started = Date.now();
        engine.runLocalSimulation(input, {});
        assert.ok(Date.now() - started < 1000, 'runLocalSimulation tardó ' + (Date.now() - started) + ' ms');
    }
});

test('el patrón de encabezados conserva los mismos cortes que la versión anterior', () => {
    // Previous pattern, kept here only as the behavioral reference on short inputs.
    const legacy = /^(?:[ \t]*#{1,6}[ \t]*)?(?:(?:PRIMERA|SEGUNDA|TERCERA|CUARTA|QUINTA|SEXTA|S[ÉE]PTIMA|OCTAVA|NOVENA|D[ÉE]CIMA)(?:[ \t]+[A-ZÁÉÍÓÚÑ]+)?\.[ \t]+[^\r\n]+|(?:CL[ÁA]USULA|ART[ÍI]CULO)[ \t]+\d+[. :—-]+[^\r\n]+|\d+[.)][ \t]+[A-ZÁÉÍÓÚÑ][A-ZÁÉÍÓÚÑ \t/—-]{3,})[ \t]*\r?$/gm;
    // Same unit-building logic as reviewUnits(), with the previous pattern.
    function legacyReviewUnits(text) {
        const positions = [0, ...Array.from(text.matchAll(legacy), x => x.index).filter(x => x > 0), text.length];
        const result = [];
        for (let i = 0; i < positions.length - 1; i++) {
            for (let start = positions[i]; start < positions[i + 1]; start += 12000) {
                const end = Math.min(start + 12000, positions[i + 1]);
                if (text.slice(start, end).trim()) result.push({ id: 'C' + (result.length + 1), start, end, text: text.slice(start, end) });
            }
        }
        return result;
    }
    const fixture = fs.readFileSync(path.join(__dirname, 'fixtures', 'contrato-ficticio-colombia.txt'), 'utf8');
    const samples = [
        fixture,
        'PRIMERA. OBJETO \t \nTexto\r\nSEGUNDA. PRECIO\r\n1. OBLIGACIONES  \t\n2) PAGO Y MORA \r\n## CLÁUSULA 3: Plazo   \nARTÍCULO 12 — Fin\n',
        'Intro\n3. ABC\n4. AB\n5. ABCD x\n6) A/B—C-D \t \n'
    ];
    const pieces = ['1. ', '2) ', 'AB', 'CD', ' ', '\t', '\r', '\n', '\r\n', 'x', '# ', 'PRIMERA. ', 'DÉCIMA SEGUNDA. ', 'CLÁUSULA 3: ', 'ARTÍCULO 12 — ', 'Ñ', '/', '—', '.', '12'];
    let seed = 7;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let i = 0; i < 5000; i++) {
        let text = '';
        for (let j = 0, n = 1 + Math.floor(random() * 12); j < n; j++) text += pieces[Math.floor(random() * pieces.length)];
        samples.push(text);
    }
    for (const text of samples) assert.deepEqual(engine.reviewUnits(text), legacyReviewUnits(text), JSON.stringify(text.slice(0, 80)));
});

test('el guardado del historial acepta el resultado tal como lo envía el cliente', async () => {
    const app = await startServer();
    try {
        const csrfResponse = await fetch(app.baseUrl + '/api/auth/csrf');
        const csrf = await csrfResponse.json();
        const csrfCookie = cookieValue(csrfResponse.headers.getSetCookie(), 'ai_csrf');
        const registered = await fetch(app.baseUrl + '/api/auth/register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf.csrfToken, Cookie: csrfCookie },
            body: JSON.stringify({ email: 'historial@example.com', password: 'clave-historial-segura-123' })
        });
        assert.equal(registered.status, 201);
        const cookies = registered.headers.getSetCookie();
        const session = cookieValue(cookies, 'ai_session');
        const sessionCsrf = cookieValue(cookies, 'ai_csrf');
        const token = decodeURIComponent(sessionCsrf.slice('ai_csrf='.length));
        const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': token, Cookie: `${session}; ${sessionCsrf}` };

        // Same flow as js/app.js: analyze, stamp() adds display fields, createHistoryRecord, POST.
        const fullText = fs.readFileSync(path.join(__dirname, 'fixtures', 'contrato-ficticio-colombia.txt'), 'utf8');
        const result = engine.runLocalSimulation(fullText, { contractType: 'servicios', jurisdiction: 'CO', party: 'proveedor', priorities: {} });
        Object.assign(result, {
            source: 'Simulación heurística local', contractType: 'servicios', jurisdiction: 'CO', jurisdictionLabel: 'Colombia',
            party: 'proveedor', date: new Date().toLocaleString(), truncated: false, originalLength: undefined, analyzedLength: undefined
        });
        const record = engine.createHistoryRecord({ title: fullText.split('\n')[0] || 'Contrato', fullText, data: result, storeFullText: false });
        const saved = await fetch(app.baseUrl + '/api/history', {
            method: 'POST', headers, body: JSON.stringify({ title: record.title, excerpt: record.excerpt, data: record.data })
        });
        assert.equal(saved.status, 201);
        const list = await (await fetch(app.baseUrl + '/api/history', { headers })).json();
        assert.equal(list.history.length, 1);
        assert.equal(list.history[0].score, result.score);

        const invalid = await fetch(app.baseUrl + '/api/history', {
            method: 'POST', headers, body: JSON.stringify({ title: record.title, excerpt: record.excerpt, data: { ...record.data, score: 101 } })
        });
        assert.equal(invalid.status, 400);
    } finally {
        await app.close();
    }
});
