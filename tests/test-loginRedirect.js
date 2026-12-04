'use strict';

// npx mocha tests/test-loginRedirect.js

require('should');

const path = require('path');
const { spawn } = require('child_process');

const PORT = 3096;
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER = path.join(__dirname, '..', 'app', 'src', 'server.js');

const HOST_USER = 'yfmadmin';
const HOST_PASS = 'YfmSecret!2026';

let serverProcess;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForServer(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            await fetch(`${BASE}/login`, { redirect: 'manual' });
            return;
        } catch {
            await sleep(200);
        }
    }
    throw new Error('Server did not become ready in time');
}

function extractCookiePair(setCookieHeader) {
    if (!setCookieHeader) return '';
    return setCookieHeader.split(';')[0];
}

describe('test-loginRedirect', function () {
    this.timeout(60000);

    before(async () => {
        serverProcess = spawn(process.execPath, [SERVER], {
            env: {
                ...process.env,
                PORT: String(PORT),
                HOST_PROTECTED: 'true',
                HOST_USER_AUTH: 'false',
                HOST_USERS: JSON.stringify([{ username: HOST_USER, password: HOST_PASS }]),
                JWT_KEY: 'test_login_redirect_jwt_key',
                NGROK_ENABLED: 'false',
                SENTRY_ENABLED: 'false',
                IP_LOOKUP_ENABLED: 'false',
                OIDC_ENABLED: 'false',
            },
            stdio: ['ignore', 'ignore', 'ignore'],
        });
        await waitForServer(40000);
    });

    after(() => {
        if (serverProcess) serverProcess.kill('SIGKILL');
    });

    it('redirects unauthenticated requests for /, /newcall, /customizeRoom, /activeRooms, and /views/landing.html to /login or /', async () => {
        for (const route of ['/', '/newcall', '/customizeRoom', '/activeRooms']) {
            const res = await fetch(`${BASE}${route}`, { redirect: 'manual' });
            res.status.should.equal(302);
            const loc = res.headers.get('location');
            loc.should.startWith('/login');
        }

        const rawViewRes = await fetch(`${BASE}/views/landing.html`, { redirect: 'manual' });
        rawViewRes.status.should.equal(302);
        rawViewRes.headers.get('location').should.equal('/');
    });

    it('serves the login page at GET /login when unauthenticated', async () => {
        const res = await fetch(`${BASE}/login`, { redirect: 'manual' });
        res.status.should.equal(200);
        const html = await res.text();
        html.should.match(/id="loginCredentialsForm"/);
        html.should.match(/id="username"/);
        html.should.match(/id="password"/);
    });

    it('rejects invalid credentials on POST /login without setting auth cookie', async () => {
        const res = await fetch(`${BASE}/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: HOST_USER, password: 'wrong-password' }),
        });
        res.status.should.equal(401);
        should.not.exist(res.headers.get('set-cookie'));
    });

    it('sets HttpOnly auth cookie on valid login, grants access to protected pages, and revokes access on /logout', async () => {
        const loginRes = await fetch(`${BASE}/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: HOST_USER, password: HOST_PASS }),
        });
        loginRes.status.should.equal(200);

        const setCookie = loginRes.headers.get('set-cookie');
        should.exist(setCookie);
        setCookie.should.match(/yfm_auth=/);
        setCookie.should.match(/HttpOnly/i);

        const cookieHeader = extractCookiePair(setCookie);

        // Authenticated GET / serves the landing (Pick a room name) page
        const homeRes = await fetch(`${BASE}/`, {
            headers: { Cookie: cookieHeader },
            redirect: 'manual',
        });
        homeRes.status.should.equal(200);
        const homeHtml = await homeRes.text();
        homeHtml.should.match(/id="roomName"/);
        homeHtml.should.match(/id="joinRoomButton"/);

        // Authenticated GET /newcall and /customizeRoom return 200
        const newCallRes = await fetch(`${BASE}/newcall`, {
            headers: { Cookie: cookieHeader },
            redirect: 'manual',
        });
        newCallRes.status.should.equal(200);

        const customRes = await fetch(`${BASE}/customizeRoom`, {
            headers: { Cookie: cookieHeader },
            redirect: 'manual',
        });
        customRes.status.should.equal(200);

        // Auth status reports protected & authenticated
        const statusRes = await fetch(`${BASE}/auth/status`, {
            headers: { Cookie: cookieHeader },
        });
        statusRes.status.should.equal(200);
        const statusData = await statusRes.json();
        statusData.should.deepEqual({ protected: true, authenticated: true });

        // Authenticated host can access /join/:roomId directly (no waiting room)
        const joinRes = await fetch(`${BASE}/join/test-room-123`, {
            headers: { Cookie: cookieHeader },
            redirect: 'manual',
        });
        joinRes.status.should.equal(200);
        const joinHtml = await joinRes.text();
        joinHtml.should.match(/id="audioBtn"/);

        // Logout clears cookie and redirects to /login
        const logoutRes = await fetch(`${BASE}/logout`, {
            headers: { Cookie: cookieHeader },
            redirect: 'manual',
        });
        logoutRes.status.should.equal(302);
        logoutRes.headers.get('location').should.equal('/login');
        const clearedCookie = extractCookiePair(logoutRes.headers.get('set-cookie'));

        // After logout, GET / redirects to /login again
        const afterLogoutHome = await fetch(`${BASE}/`, {
            headers: { Cookie: clearedCookie },
            redirect: 'manual',
        });
        afterLogoutHome.status.should.equal(302);
        afterLogoutHome.headers.get('location').should.equal('/login');
    });
});
