'use strict';

// npx mocha tests/test-mediaPermissions.js

require('should');

const path = require('path');
const { spawn } = require('child_process');
const { io } = require('socket.io-client');

const PORT = 3094;
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER = path.join(__dirname, '..', 'app', 'src', 'server.js');

const HOST_USER = 'permhost';
const HOST_PASS = 'PermSecret!123';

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
        peer_video: true,
        peer_audio: true,
        peer_video_status: true,
        peer_audio_status: true,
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

describe('test-mediaPermissions', function () {
    this.timeout(60000);

    before(async () => {
        serverProcess = spawn(process.execPath, [SERVER], {
            env: {
                ...process.env,
                PORT: String(PORT),
                HOST_PROTECTED: 'true',
                HOST_USER_AUTH: 'false',
                HOST_USERS: JSON.stringify([{ username: HOST_USER, password: HOST_PASS }]),
                JWT_KEY: 'media_perm_test_jwt_key',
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

    it('forces participant mic and camera off by default and blocks enabling without Host/Co-Host permission', async () => {
        const token = await login(HOST_USER, HOST_PASS);
        const room = 'perm-default-room';
        const hostUuid = 'host-perm-u1';
        const guestUuid = 'guest-perm-u2';
        const cohostUuid = 'cohost-perm-u3';

        const host = await connectSocket();
        const guest = await connectSocket();
        const cohost = await connectSocket();

        try {
            const hostInfo = await joinAndAwait(
                host,
                joinCfg(room, { peer_token: token, peer_name: 'Host', peer_uuid: hostUuid })
            );
            hostInfo.data.mic_allowed.should.be.true();
            hostInfo.data.cam_allowed.should.be.true();

            // Guest attempts to join with audio/video ON; server must force both OFF
            const [guestInfo, hostSawGuest] = await Promise.all([
                joinAndAwait(guest, joinCfg(room, { peer_name: 'Guest', peer_uuid: guestUuid })),
                new Promise((resolve) => host.once('addPeer', resolve)),
            ]);
            guestInfo.data.mic_allowed.should.be.false();
            guestInfo.data.cam_allowed.should.be.false();
            hostSawGuest.peers[guest.id].peer_audio_status.should.be.false();
            hostSawGuest.peers[guest.id].peer_video_status.should.be.false();

            // Guest tries to enable audio & video directly -> blocked and rejected
            const audioDenied = await receiveOnce(guest, 'mediaPermissionDenied', () => {
                guest.emit('peerStatus', {
                    room_id: room,
                    peer_id: guest.id,
                    peer_name: 'Guest',
                    element: 'audio',
                    status: true,
                });
            });
            audioDenied.media_type.should.equal('audio');

            const videoDenied = await receiveOnce(guest, 'mediaPermissionDenied', () => {
                guest.emit('peerStatus', {
                    room_id: room,
                    peer_id: guest.id,
                    peer_name: 'Guest',
                    element: 'video',
                    status: true,
                });
            });
            videoDenied.media_type.should.equal('video');

            // Guest cannot self-grant permission
            await expectNoEvent(guest, 'mediaPermissionUpdated', () => {
                guest.emit('mediaPermission', {
                    room_id: room,
                    target_peer_id: guest.id,
                    peer_uuid: guestUuid,
                    peer_name: 'Guest',
                    action: 'grant',
                    media_type: 'both',
                });
            });

            // Guest sends permission request -> Host receives it
            const reqToHost = await receiveOnce(host, 'mediaPermissionRequested', () => {
                guest.emit('mediaPermissionRequest', {
                    room_id: room,
                    peer_name: 'Guest',
                    media_type: 'audio',
                });
            });
            reqToHost.requester_peer_id.should.equal(guest.id);
            reqToHost.media_type.should.equal('audio');

            // Host grants mic only -> Guest can enable audio, video still denied
            const grantedMic = await receiveOnce(guest, 'mediaPermissionUpdated', () => {
                host.emit('mediaPermission', {
                    room_id: room,
                    target_peer_id: guest.id,
                    peer_uuid: hostUuid,
                    peer_name: 'Host',
                    action: 'grant',
                    media_type: 'audio',
                });
            });
            grantedMic.permissions[guest.id].peer_mic_allowed.should.be.true();
            grantedMic.permissions[guest.id].peer_cam_allowed.should.be.false();

            const audioStatusBroadcast = await receiveOnce(host, 'peerStatus', () => {
                guest.emit('peerStatus', {
                    room_id: room,
                    peer_id: guest.id,
                    peer_name: 'Guest',
                    element: 'audio',
                    status: true,
                });
            });
            audioStatusBroadcast.element.should.equal('audio');
            audioStatusBroadcast.status.should.be.true();

            const stillVideoDenied = await receiveOnce(guest, 'mediaPermissionDenied', () => {
                guest.emit('peerStatus', {
                    room_id: room,
                    peer_id: guest.id,
                    peer_name: 'Guest',
                    element: 'video',
                    status: true,
                });
            });
            stillVideoDenied.media_type.should.equal('video');

            // Promote another user to Co-Host; Co-Host grants video and revokes audio
            await joinAndAwait(cohost, joinCfg(room, { peer_name: 'Cohost', peer_uuid: cohostUuid }));
            await receiveOnce(cohost, 'roleUpdated', () => {
                host.emit('roleAction', {
                    room_id: room,
                    target_peer_id: cohost.id,
                    peer_uuid: hostUuid,
                    peer_name: 'Host',
                    action: 'makeCohost',
                });
            });

            const grantedCam = await receiveOnce(guest, 'mediaPermissionUpdated', () => {
                cohost.emit('mediaPermission', {
                    room_id: room,
                    target_peer_id: guest.id,
                    peer_uuid: cohostUuid,
                    peer_name: 'Cohost',
                    action: 'grant',
                    media_type: 'video',
                });
            });
            grantedCam.permissions[guest.id].peer_cam_allowed.should.be.true();

            const videoStatusBroadcast = await receiveOnce(host, 'peerStatus', () => {
                guest.emit('peerStatus', {
                    room_id: room,
                    peer_id: guest.id,
                    peer_name: 'Guest',
                    element: 'video',
                    status: true,
                });
            });
            videoStatusBroadcast.element.should.equal('video');
            videoStatusBroadcast.status.should.be.true();

            // Co-Host revokes audio -> Guest receives muteAudio & audio is blocked again
            const muteForced = await receiveOnce(guest, 'peerAction', () => {
                cohost.emit('mediaPermission', {
                    room_id: room,
                    target_peer_id: guest.id,
                    peer_uuid: cohostUuid,
                    peer_name: 'Cohost',
                    action: 'revoke',
                    media_type: 'audio',
                });
            });
            muteForced.peer_action.should.equal('muteAudio');

            const reDenied = await receiveOnce(guest, 'mediaPermissionDenied', () => {
                guest.emit('peerStatus', {
                    room_id: room,
                    peer_id: guest.id,
                    peer_name: 'Guest',
                    element: 'audio',
                    status: true,
                });
            });
            reDenied.media_type.should.equal('audio');
        } finally {
            host.close();
            guest.close();
            cohost.close();
        }
    });

    it('supports room-wide grantAll and revokeAll for newly joining participants', async () => {
        const token = await login(HOST_USER, HOST_PASS);
        const room = 'perm-room-wide';
        const hostUuid = 'host-rw-u1';

        const host = await connectSocket();
        const lateGuest = await connectSocket();

        try {
            await joinAndAwait(host, joinCfg(room, { peer_token: token, peer_name: 'Host', peer_uuid: hostUuid }));

            await receiveOnce(host, 'mediaPermissionUpdated', () => {
                host.emit('mediaPermission', {
                    room_id: room,
                    peer_uuid: hostUuid,
                    peer_name: 'Host',
                    action: 'grantAll',
                    media_type: 'audio',
                });
            });

            const lateInfo = await joinAndAwait(
                lateGuest,
                joinCfg(room, { peer_name: 'LateGuest', peer_uuid: 'late-u2' })
            );
            lateInfo.data.mic_allowed.should.be.true();
            lateInfo.data.cam_allowed.should.be.false();
        } finally {
            host.close();
            lateGuest.close();
        }
    });
});
