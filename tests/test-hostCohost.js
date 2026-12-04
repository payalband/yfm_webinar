'use strict';

// npx mocha tests/test-hostCohost.js

require('should');

const path = require('path');
const { spawn } = require('child_process');
const { io } = require('socket.io-client');

const PORT = 3095;
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER = path.join(__dirname, '..', 'app', 'src', 'server.js');

const HOST_USER = 'hostadmin';
const HOST_PASS = 'HostSecret!123';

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

function connectSocket() {
    return new Promise((resolve, reject) => {
        const socket = io(BASE, { transports: ['websocket'], reconnection: false, forceNew: true });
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
        const timer = setTimeout(() => resolve({ event: 'timeout' }), timeoutMs);
        socket.once('serverInfo', (data) => {
            clearTimeout(timer);
            resolve({ event: 'serverInfo', data });
        });
        socket.once('unauthorized', () => {
            clearTimeout(timer);
            resolve({ event: 'unauthorized' });
        });
    socket.emit('join', cfg);
    });
}

function receiveOnce(socket, event, emit, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${event} not received`)), timeoutMs);
        socket.once(event, (data) => {
            clearTimeout(timer);
            resolve(data);
        });
        emit();
    });
}

function expectNoEvent(socket, event, emit, waitMs = 350) {
    return new Promise((resolve, reject) => {
        const onEvent = (data) => {
            clearTimeout(timer);
            reject(new Error(`Unexpected ${event}: ${JSON.stringify(data)}`));
        };
        socket.once(event, onEvent);
        const timer = setTimeout(() => {
            socket.off(event, onEvent);
            resolve();
        }, waitMs);
        emit();
    });
}

async function login(username, password) {
    const res = await fetch(`${BASE}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
    });
    const data = await res.json();
    return data.message;
}

describe('test-hostCohost', function () {
    this.timeout(60000);

    before(async () => {
        serverProcess = spawn(process.execPath, [SERVER], {
            env: {
                ...process.env,
                PORT: String(PORT),
                HOST_PROTECTED: 'true',
                HOST_USER_AUTH: 'false',
                HOST_USERS: JSON.stringify([{ username: HOST_USER, password: HOST_PASS }]),
                JWT_KEY: 'host_cohost_test_jwt_key',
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

    it('assigns Host to room opener, Participant to guest, and Co-Host to second authenticated host', async () => {
        const token = await login(HOST_USER, HOST_PASS);
        const room = 'cohost-auto-room';

        const host = await connectSocket();
        const guest = await connectSocket();
        const secondHost = await connectSocket();

        try {
            const r1 = await joinAndAwait(
                host,
                joinCfg(room, { peer_token: token, peer_name: 'PrimaryHost', peer_uuid: 'host-u1' })
            );
            r1.event.should.equal('serverInfo');
            r1.data.is_host.should.be.true();
            r1.data.is_cohost.should.be.false();
            r1.data.is_presenter.should.be.true();
            r1.data.peer_role.should.equal('host');

            const r2 = await joinAndAwait(
                guest,
                joinCfg(room, { peer_name: 'GuestUser', peer_uuid: 'guest-u2' })
            );
            r2.event.should.equal('serverInfo');
            r2.data.is_host.should.be.false();
            r2.data.is_cohost.should.be.false();
            r2.data.is_presenter.should.be.false();
            r2.data.peer_role.should.equal('participant');

            const r3 = await joinAndAwait(
                secondHost,
                joinCfg(room, { peer_token: token, peer_name: 'SecondHost', peer_uuid: 'host-u3' })
            );
            r3.event.should.equal('serverInfo');
            r3.data.is_host.should.be.false();
            r3.data.is_cohost.should.be.true();
            r3.data.is_presenter.should.be.true();
            r3.data.peer_role.should.equal('cohost');
        } finally {
            host.close();
            guest.close();
            secondHost.close();
        }
    });

    it('allows Host to promote/demote Co-Host, enforces Co-Host boundaries, and supports Host transfer', async () => {
        const token = await login(HOST_USER, HOST_PASS);
        const room = 'cohost-live-room';

        const host = await connectSocket();
        const p1 = await connectSocket();
        const p2 = await connectSocket();

        try {
            const hostUuid = 'host-uuid-1';
            const p1Uuid = 'p1-uuid-2';
            const p2Uuid = 'p2-uuid-3';

            await joinAndAwait(
                host,
                joinCfg(room, { peer_token: token, peer_name: 'Host', peer_uuid: hostUuid })
            );
            await joinAndAwait(p1, joinCfg(room, { peer_name: 'Alice', peer_uuid: p1Uuid }));
            await joinAndAwait(p2, joinCfg(room, { peer_name: 'Bob', peer_uuid: p2Uuid }));

            // Participant cannot promote themselves or others
            await expectNoEvent(p1, 'roleUpdated', () => {
                p1.emit('roleAction', {
                    room_id: room,
                    target_peer_id: p2.id,
                    peer_uuid: p1Uuid,
                    peer_name: 'Alice',
                    action: 'makeCohost',
                });
            });

            // Host promotes Alice (p1) to Co-Host
            const promoted = await receiveOnce(p1, 'roleUpdated', () => {
                host.emit('roleAction', {
                    room_id: room,
                    target_peer_id: p1.id,
                    peer_uuid: hostUuid,
                    peer_name: 'Host',
                    action: 'makeCohost',
                });
            });
            promoted.action.should.equal('makeCohost');
            promoted.roles[p1.id].should.deepEqual({
                peer_presenter: true,
                peer_role: 'cohost',
                peer_mic_allowed: true,
                peer_cam_allowed: true,
            });
            JSON.stringify(promoted).should.not.match(new RegExp(p1Uuid));
            JSON.stringify(promoted).should.not.match(new RegExp(hostUuid));

            // Co-Host Alice CAN mute normal participant Bob
            const muteBob = await receiveOnce(p2, 'peerAction', () => {
                p1.emit('peerAction', {
                    room_id: room,
                    peer_id: p2.id,
                    peer_uuid: p1Uuid,
                    peer_name: 'Alice',
                    peer_action: 'muteAudio',
                    send_to_all: false,
                });
            });
            muteBob.peer_action.should.equal('muteAudio');

            // Co-Host Alice CANNOT kick out or force-mute the Primary Host
            await expectNoEvent(host, 'kickOut', () => {
                p1.emit('kickOut', {
                    room_id: room,
                    peer_id: host.id,
                    peer_uuid: p1Uuid,
                    peer_name: 'Alice',
                });
            });
            await expectNoEvent(host, 'peerAction', () => {
                p1.emit('peerAction', {
                    room_id: room,
                    peer_id: host.id,
                    peer_uuid: p1Uuid,
                    peer_name: 'Alice',
                    peer_action: 'muteAudio',
                    send_to_all: false,
                });
            });

            // Co-Host Alice CANNOT manage roles
            await expectNoEvent(p2, 'roleUpdated', () => {
                p1.emit('roleAction', {
                    room_id: room,
                    target_peer_id: p2.id,
                    peer_uuid: p1Uuid,
                    peer_name: 'Alice',
                    action: 'makeCohost',
                });
            });

            // Host demotes Co-Host Alice back to Participant
            const demoted = await receiveOnce(p1, 'roleUpdated', () => {
                host.emit('roleAction', {
                    room_id: room,
                    target_peer_id: p1.id,
                    peer_uuid: hostUuid,
                    peer_name: 'Host',
                    action: 'removeCohost',
                });
            });
            demoted.roles[p1.id].should.deepEqual({
                peer_presenter: false,
                peer_role: 'participant',
                peer_mic_allowed: false,
                peer_cam_allowed: false,
            });

            // Demoted Alice can no longer mute Bob
            await expectNoEvent(p2, 'peerAction', () => {
                p1.emit('peerAction', {
                    room_id: room,
                    peer_id: p2.id,
                    peer_uuid: p1Uuid,
                    peer_name: 'Alice',
                    peer_action: 'muteAudio',
                    send_to_all: false,
                });
            });

            // Host transfers Host role to Bob (p2); original Host becomes Co-Host
            const transferred = await receiveOnce(p2, 'roleUpdated', () => {
                host.emit('roleAction', {
                    room_id: room,
                    target_peer_id: p2.id,
                    peer_uuid: hostUuid,
                    peer_name: 'Host',
                    action: 'transferHost',
                });
            });
            transferred.roles[p2.id].should.deepEqual({
                peer_presenter: true,
                peer_role: 'host',
                peer_mic_allowed: true,
                peer_cam_allowed: true,
            });
            transferred.roles[host.id].should.deepEqual({
                peer_presenter: true,
                peer_role: 'cohost',
                peer_mic_allowed: true,
                peer_cam_allowed: true,
            });

            // New Host Bob can now promote Alice to Co-Host
            const bobPromotesAlice = await receiveOnce(p1, 'roleUpdated', () => {
                p2.emit('roleAction', {
                    room_id: room,
                    target_peer_id: p1.id,
                    peer_uuid: p2Uuid,
                    peer_name: 'Bob',
                    action: 'makeCohost',
                });
            });
            bobPromotesAlice.roles[p1.id].should.deepEqual({
                peer_presenter: true,
                peer_role: 'cohost',
                peer_mic_allowed: true,
                peer_cam_allowed: true,
            });
        } finally {
            host.close();
            p1.close();
            p2.close();
        }
    });
});
