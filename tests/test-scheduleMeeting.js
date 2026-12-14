'use strict';

// npx mocha tests/test-scheduleMeeting.js

require('should');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { io } = require('socket.io-client');

const { ScheduledMeetingsStore } = require('../app/src/scheduledMeetings');

const SERVER = path.join(__dirname, '..', 'app', 'src', 'server.js');
const HOST_USER = 'schedadmin';
const HOST_PASS = 'SchedSecret!2026';
const OTHER_USER = 'schedguest';
const OTHER_PASS = 'GuestSecret!2026';

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForServer(baseUrl, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            await fetch(`${baseUrl}/login`, { redirect: 'manual' });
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

function connectSocket(baseUrl, cookieHeader = '') {
    return new Promise((resolve, reject) => {
        const opts = {
            transports: ['websocket'],
            reconnection: false,
            forceNew: true,
        };
        if (cookieHeader) {
            opts.extraHeaders = { Cookie: cookieHeader };
        }
        const socket = io(baseUrl, opts);
        const timer = setTimeout(() => reject(new Error('socket connect timeout')), 8000);
        socket.on('connect', () => {
            clearTimeout(timer);
            resolve(socket);
        });
        socket.on('connect_error', (err) => {
            clearTimeout(timer);
            reject(err);
        });
    });
}

function joinCfg(channel, extra = {}) {
    return {
        channel,
        channel_password: '',
        peer_uuid: 'uuid-' + Math.random().toString(36).slice(2),
        peer_name: 'tester',
        peer_avatar: '',
        peer_video: false,
        peer_audio: false,
        peer_video_status: false,
        peer_audio_status: false,
        peer_screen_status: false,
        peer_hand_status: false,
        peer_rec_status: false,
        peer_privacy_status: false,
        peer_info: {},
        ...extra,
    };
}

function joinAndAwait(socket, cfg, timeoutMs = 6000) {
    return new Promise((resolve) => {
        const done = (result) => {
            clearTimeout(timer);
            resolve(result);
        };
        const timer = setTimeout(() => resolve({ event: 'timeout' }), timeoutMs);
        socket.once('unauthorized', () => done({ event: 'unauthorized' }));
        socket.once('meetingNotStarted', (data) => done({ event: 'meetingNotStarted', data }));
        socket.once('roomIsLocked', () => done({ event: 'roomIsLocked' }));
        socket.once('serverInfo', (data) => done({ event: 'serverInfo', data }));
        socket.emit('join', cfg);
    });
}

describe('ScheduledMeetingsStore (unit)', function () {
    let tmpDir;
    let storePath;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yfm-sched-unit-'));
        storePath = path.join(tmpDir, 'scheduledMeetings.json');
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('creates a meeting with short code, invitation message with time, and persists to disk', () => {
        const store = new ScheduledMeetingsStore(storePath);
        const futureIso = new Date(Date.now() + 30 * 60 * 1000).toISOString();
        const meeting = store.create({
            title: 'Product Launch Webinar',
            scheduledAt: futureIso,
            durationMinutes: 45,
            hostName: 'Ananya',
            timezone: 'Asia/Kolkata',
            createdBy: 'admin',
        });

        meeting.shortCode.should.match(/^[a-z0-9]{6,}$/);
        meeting.roomId.should.startWith('product-launch-webinar-');
        meeting.title.should.equal('Product Launch Webinar');
        store.isBeforeStartTime(meeting).should.equal(true);

        const shortUrl = `https://meet.example.com/m/${meeting.shortCode}`;
        const invite = store.buildInvitationMessage(meeting, shortUrl);
        invite.should.match(/Product Launch Webinar/);
        invite.should.match(/Ananya/);
        invite.should.match(/45 minutes/);
        invite.should.match(new RegExp(shortUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        invite.should.match(/Time:/);

        // Reload from disk
        const reloaded = new ScheduledMeetingsStore(storePath);
        const loadedByCode = reloaded.getByShortCode(meeting.shortCode);
        should.exist(loadedByCode);
        loadedByCode.roomId.should.equal(meeting.roomId);
    });

    it('rejects past scheduled times and empty titles', () => {
        const store = new ScheduledMeetingsStore(storePath);
        (() => store.create({ title: '', scheduledAt: new Date(Date.now() + 60000).toISOString() })).should.throw();
        (() =>
            store.create({
                title: 'Past Meeting',
                scheduledAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
            })).should.throw();
    });
});

describe('Schedule Meeting E2E (HOST_PROTECTED=true)', function () {
    this.timeout(60000);

    const PORT = 3094;
    const BASE = `http://127.0.0.1:${PORT}`;
    let serverProcess;
    let tmpDir;
    let storePath;
    let hostCookie;
    let otherCookie;

    before(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yfm-sched-e2e1-'));
        storePath = path.join(tmpDir, 'scheduledMeetings.json');
        serverProcess = spawn(process.execPath, [SERVER], {
            env: {
                ...process.env,
                PORT: String(PORT),
                HOST_PROTECTED: 'true',
                HOST_USER_AUTH: 'false',
                HOST_USERS: JSON.stringify([
                    { username: HOST_USER, password: HOST_PASS },
                    { username: OTHER_USER, password: OTHER_PASS },
                ]),
                JWT_KEY: 'test_schedule_protected_jwt',
                SCHEDULE_STORE_PATH: storePath,
                NGROK_ENABLED: 'false',
                SENTRY_ENABLED: 'false',
                IP_LOOKUP_ENABLED: 'false',
                OIDC_ENABLED: 'false',
            },
            stdio: ['ignore', 'ignore', 'ignore'],
        });
        await waitForServer(BASE, 40000);

        const loginRes1 = await fetch(`${BASE}/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: HOST_USER, password: HOST_PASS }),
        });
        hostCookie = extractCookiePair(loginRes1.headers.get('set-cookie'));

        const loginRes2 = await fetch(`${BASE}/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: OTHER_USER, password: OTHER_PASS }),
        });
        otherCookie = extractCookiePair(loginRes2.headers.get('set-cookie'));
    });

    after(() => {
        if (serverProcess) serverProcess.kill('SIGKILL');
        if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('gates /schedule behind login and allows authenticated host to schedule and get short invite', async () => {
        const unauthPage = await fetch(`${BASE}/schedule`, { redirect: 'manual' });
        unauthPage.status.should.equal(302);
        unauthPage.headers.get('location').should.startWith('/login');

        const authPage = await fetch(`${BASE}/schedule`, {
            headers: { Cookie: hostCookie },
            redirect: 'manual',
        });
        authPage.status.should.equal(200);
        const html = await authPage.text();
        html.should.match(/id="scheduleForm"/);

        const scheduledAt = new Date(Date.now() + 20 * 60 * 1000).toISOString();
        const createRes = await fetch(`${BASE}/api/schedule`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Cookie: hostCookie,
            },
            body: JSON.stringify({
                title: 'Protected Sync',
                scheduledAt,
                durationMinutes: 30,
                hostName: 'Host Admin',
                timezone: 'Asia/Kolkata',
            }),
        });
        createRes.status.should.equal(201);
        const created = await createRes.json();
        created.shortUrl.should.match(/\/m\/[a-z0-9]+$/);
        created.invitationMessage.should.match(/Protected Sync/);
        created.invitationMessage.should.match(/Time:/);
        created.invitationMessage.should.containEql(created.shortUrl);

        // Short link resolves to /join/:roomId
        const shortRes = await fetch(created.shortUrl, { redirect: 'manual' });
        shortRes.status.should.equal(302);
        shortRes.headers.get('location').should.equal(`/join/${encodeURIComponent(created.meeting.roomId)}`);
    });

    it('blocks other participants before scheduled time even after host opens the room early', async () => {
        const scheduledAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
        const createRes = await fetch(`${BASE}/api/schedule`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Cookie: hostCookie,
            },
            body: JSON.stringify({
                title: 'Early Host Lock Test',
                scheduledAt,
                timezone: 'UTC',
            }),
        });
        createRes.status.should.equal(201);
        const { meeting } = await createRes.json();

        // Host enters the room early via Socket.IO
        const hostSocket = await connectSocket(BASE, hostCookie);
        try {
            const hostJoin = await joinAndAwait(hostSocket, joinCfg(meeting.roomId, { peer_name: 'Host' }));
            hostJoin.event.should.equal('serverInfo');
            hostJoin.data.is_host.should.equal(true);

            // Participant visits /join/:roomId before scheduled time -> gets Waiting Room, NOT client.html
            const guestHttp = await fetch(`${BASE}/join/${encodeURIComponent(meeting.roomId)}`, {
                redirect: 'manual',
            });
            guestHttp.status.should.equal(200);
            const guestHtml = await guestHttp.text();
            guestHtml.should.match(/id="waitingScheduleBox"/);

            // Participant visits /join?room=... before scheduled time -> redirected to waiting room
            const guestQueryHttp = await fetch(`${BASE}/join?room=${encodeURIComponent(meeting.roomId)}`, {
                redirect: 'manual',
            });
            guestQueryHttp.status.should.equal(302);
            guestQueryHttp.headers.get('location').should.equal(`/join/${encodeURIComponent(meeting.roomId)}`);

            // /isRoomActive reports false (beforeStartTime: true) to participant even though host is in room
            const activeRes = await fetch(`${BASE}/isRoomActive`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ roomId: meeting.roomId }),
            });
            activeRes.status.should.equal(200);
            const activeData = await activeRes.json();
            activeData.message.should.equal(false);
            activeData.beforeStartTime.should.equal(true);
            activeData.scheduled.should.equal(true);

            // Unauthenticated Socket.IO join is rejected with meetingNotStarted
            const guestSocket = await connectSocket(BASE);
            try {
                const guestJoin = await joinAndAwait(guestSocket, joinCfg(meeting.roomId, { peer_name: 'Guest' }));
                guestJoin.event.should.equal('meetingNotStarted');
            } finally {
                guestSocket.close();
            }

            // Different logged-in user (not creator) is also rejected before scheduled time
            const otherSocket = await connectSocket(BASE, otherCookie);
            try {
                const otherJoin = await joinAndAwait(otherSocket, joinCfg(meeting.roomId, { peer_name: 'OtherUser' }));
                otherJoin.event.should.equal('meetingNotStarted');
            } finally {
                otherSocket.close();
            }
        } finally {
            hostSocket.close();
        }
    });

    it('allows participants to join once scheduled start time is reached', async () => {
        const scheduledAt = new Date(Date.now() + 1800).toISOString();
        const createRes = await fetch(`${BASE}/api/schedule`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Cookie: hostCookie,
            },
            body: JSON.stringify({
                title: 'Imminent Meeting',
                scheduledAt,
                timezone: 'UTC',
            }),
        });
        createRes.status.should.equal(201);
        const { meeting } = await createRes.json();

        const hostSocket = await connectSocket(BASE, hostCookie);
        try {
            const hostJoin = await joinAndAwait(hostSocket, joinCfg(meeting.roomId));
            hostJoin.event.should.equal('serverInfo');

            // Before 1.8s elapses: blocked
            const earlySocket = await connectSocket(BASE);
            try {
                const earlyRes = await joinAndAwait(earlySocket, joinCfg(meeting.roomId));
                earlyRes.event.should.equal('meetingNotStarted');
            } finally {
                earlySocket.close();
            }

            // Wait past scheduled start time
            await sleep(2100);

            const activeRes = await fetch(`${BASE}/isRoomActive`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ roomId: meeting.roomId }),
            });
            const activeData = await activeRes.json();
            activeData.beforeStartTime.should.equal(false);
            activeData.message.should.equal(true);

            const guestSocket = await connectSocket(BASE);
            try {
                const guestJoin = await joinAndAwait(guestSocket, joinCfg(meeting.roomId, { peer_name: 'OnTimeGuest' }));
                guestJoin.event.should.equal('serverInfo');
                guestJoin.data.is_presenter.should.equal(false);
            } finally {
                guestSocket.close();
            }
        } finally {
            hostSocket.close();
        }
    });
});

describe('Schedule Meeting E2E (HOST_PROTECTED=false)', function () {
    this.timeout(60000);

    const PORT = 3093;
    const BASE = `http://127.0.0.1:${PORT}`;
    let serverProcess;
    let tmpDir;
    let storePath;

    before(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yfm-sched-e2e2-'));
        storePath = path.join(tmpDir, 'scheduledMeetings.json');
        serverProcess = spawn(process.execPath, [SERVER], {
            env: {
                ...process.env,
                PORT: String(PORT),
                HOST_PROTECTED: 'false',
                HOST_USER_AUTH: 'false',
                JWT_KEY: 'test_schedule_open_jwt',
                SCHEDULE_STORE_PATH: storePath,
                NGROK_ENABLED: 'false',
                SENTRY_ENABLED: 'false',
                IP_LOOKUP_ENABLED: 'false',
                OIDC_ENABLED: 'false',
            },
            stdio: ['ignore', 'ignore', 'ignore'],
        });
        await waitForServer(BASE, 40000);
    });

    after(() => {
        if (serverProcess) serverProcess.kill('SIGKILL');
        if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('blocks participants without hostKey before scheduled time even when HOST_PROTECTED=false, then allows at start time', async () => {
        const scheduledAt = new Date(Date.now() + 2000).toISOString();
        const createRes = await fetch(`${BASE}/api/schedule`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                title: 'Open Mode Webinar',
                scheduledAt,
                timezone: 'UTC',
            }),
        });
        createRes.status.should.equal(201);
        const created = await createRes.json();
        const roomId = created.meeting.roomId;

        // Participant hitting /join/:roomId before start time sees waitingRoom, not client
        const earlyHttp = await fetch(`${BASE}/join/${encodeURIComponent(roomId)}`, { redirect: 'manual' });
        earlyHttp.status.should.equal(200);
        const earlyHtml = await earlyHttp.text();
        earlyHtml.should.match(/id="waitingScheduleBox"/);

        // Participant Socket.IO join without host_key is rejected with meetingNotStarted
        const earlySocket = await connectSocket(BASE);
        try {
            const res = await joinAndAwait(earlySocket, joinCfg(roomId));
            res.event.should.equal('meetingNotStarted');
        } finally {
            earlySocket.close();
        }

        // Host using hostStartUrl can enter early
        const hostStartRes = await fetch(created.hostStartUrl, { redirect: 'manual' });
        hostStartRes.status.should.equal(302);
        const hostJoinLoc = hostStartRes.headers.get('location');
        const hostJoinPage = await fetch(`${BASE}${hostJoinLoc}`, { redirect: 'manual' });
        hostJoinPage.status.should.equal(200);
        const hostHtml = await hostJoinPage.text();
        hostHtml.should.not.match(/id="waitingScheduleBox"/);

        // Wait past scheduled start time
        await sleep(2300);

        const activeRes = await fetch(`${BASE}/isRoomActive`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ roomId }),
        });
        activeRes.status.should.equal(200);
        const activeData = await activeRes.json();
        activeData.message.should.equal(true);
        activeData.beforeStartTime.should.equal(false);

        const onTimeSocket = await connectSocket(BASE);
        try {
            const res = await joinAndAwait(onTimeSocket, joinCfg(roomId));
            res.event.should.equal('serverInfo');
        } finally {
            onTimeSocket.close();
        }
    });

    it('keeps scheduled host role when the host leaves and rejoins (even from a new device/session)', async () => {
        const scheduledAt = new Date(Date.now() + 1500).toISOString();
        const createRes = await fetch(`${BASE}/api/schedule`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                title: 'Host Rejoin Scheduled',
                scheduledAt,
                timezone: 'UTC',
            }),
        });
        createRes.status.should.equal(201);
        const created = await createRes.json();
        const roomId = created.meeting.roomId;
        const hostKey = new URL(created.hostStartUrl).searchParams.get('hostKey');

        // Host starts the meeting
        const host1 = await connectSocket(BASE);
        const firstJoin = await joinAndAwait(
            host1,
            joinCfg(roomId, { host_key: hostKey, peer_uuid: 'sched-host-dev1', peer_name: 'YFM Host' })
        );
        firstJoin.event.should.equal('serverInfo');
        firstJoin.data.is_host.should.equal(true);
        host1.close();

        await sleep(1800);

        // Guest joins while host is away -> must NOT steal host role
        const guest = await connectSocket(BASE);
        try {
            const guestJoin = await joinAndAwait(guest, joinCfg(roomId, { peer_name: 'Guest' }));
            guestJoin.event.should.equal('serverInfo');
            guestJoin.data.is_host.should.equal(false);

            // Host rejoins from a different device/UUID and display name -> still Host
            const host2 = await connectSocket(BASE);
            try {
                const secondJoin = await joinAndAwait(
                    host2,
                    joinCfg(roomId, { host_key: hostKey, peer_uuid: 'sched-host-dev2', peer_name: 'Your Future Mantra' })
                );
                secondJoin.event.should.equal('serverInfo');
                secondJoin.data.is_host.should.equal(true);
                secondJoin.data.peer_role.should.equal('host');
            } finally {
                host2.close();
            }
        } finally {
            guest.close();
        }
    });
});
