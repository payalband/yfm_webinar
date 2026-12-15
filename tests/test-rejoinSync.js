'use strict';

require('should');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { io } = require('socket.io-client');

const PORT = 3097;
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER = path.join(__dirname, '..', 'app', 'src', 'server.js');

const HOST_USER = 'admin';
const HOST_PASS = 'RejoinSecret!2026';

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

function connectSocket(cookieHeader = '') {
    return new Promise((resolve, reject) => {
        const opts = { transports: ['websocket'], reconnection: false, forceNew: true };
        if (cookieHeader) {
            opts.extraHeaders = { Cookie: cookieHeader };
        }
        const socket = io(BASE, opts);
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

function joinAndCollect(socket, cfg) {
    return new Promise((resolve, reject) => {
        const addPeers = [];
        const timer = setTimeout(() => reject(new Error('join timeout')), 5000);
        const onAddPeer = (data) => addPeers.push(data);
        socket.on('addPeer', onAddPeer);
        socket.once('serverInfo', (info) => {
            clearTimeout(timer);
            socket.off('addPeer', onAddPeer);
            resolve({ info, addPeers });
        });
        socket.once('unauthorized', () => {
            clearTimeout(timer);
            socket.off('addPeer', onAddPeer);
            reject(new Error('unauthorized'));
        });
        socket.emit('join', {
            channel_password: '',
            peer_avatar: '',
            peer_video: true,
            peer_audio: true,
            peer_video_status: false,
            peer_audio_status: true,
            peer_screen_status: false,
            peer_hand_status: false,
            peer_rec_status: false,
            peer_privacy_status: false,
            peer_info: {},
            ...cfg,
        });
    });
}

function onceEvent(socket, event) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), 5000);
        socket.once(event, (data) => {
            clearTimeout(timer);
            resolve(data);
        });
    });
}

describe('Leave and Rejoin Room Synchronization', function () {
    this.timeout(60000);

    let serverProcess;
    let tmpDir;
    let hostToken;
    let hostCookie;

    before(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yfm-rejoin-test-'));
        serverProcess = spawn(process.execPath, [SERVER], {
            env: {
                ...process.env,
                PORT: String(PORT),
                HOST_PROTECTED: 'true',
                HOST_USER_AUTH: 'false',
                HOST_USERS: JSON.stringify([{ username: HOST_USER, password: HOST_PASS }]),
                JWT_KEY: 'test_rejoin_jwt_key',
                SCHEDULE_STORE_PATH: path.join(tmpDir, 'scheduledMeetings.json'),
                NGROK_ENABLED: 'false',
                SENTRY_ENABLED: 'false',
                IP_LOOKUP_ENABLED: 'false',
                OIDC_ENABLED: 'false',
            },
            stdio: ['ignore', 'ignore', 'ignore'],
        });
        await waitForServer(30000);

        const loginRes = await fetch(`${BASE}/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: HOST_USER, password: HOST_PASS }),
        });
        hostCookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
        const json = await loginRes.json();
        hostToken = json.message;
    });

    after(() => {
        if (serverProcess) serverProcess.kill('SIGKILL');
        if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('synchronizes participants on both sides when guest or host leaves and rejoins the same room', async () => {
        const room = 'rejoin-sync-room';
        let host = await connectSocket(hostCookie);
        let guest = await connectSocket();

        try {
            const hJoin1 = await joinAndCollect(host, {
                channel: room,
                peer_uuid: 'sync-host-uuid',
                peer_name: 'HostUser',
                peer_token: hostToken,
            });
            hJoin1.info.peers_count.should.equal(1);

            const hostSeesGuest1 = onceEvent(host, 'addPeer');
            const gJoin1 = await joinAndCollect(guest, {
                channel: room,
                peer_uuid: 'sync-guest-uuid',
                peer_name: 'GuestUser',
                peer_token: false,
            });
            const hAdd1 = await hostSeesGuest1;
            gJoin1.info.peers_count.should.equal(2);
            gJoin1.addPeers.length.should.equal(1);
            gJoin1.addPeers[0].peer_id.should.equal(host.id);
            hAdd1.peer_id.should.equal(guest.id);

            // Guest leaves
            const guestIdBeforeLeave = guest.id;
            const hostSeesGuestLeave = onceEvent(host, 'removePeer');
            guest.close();
            const removedGuest = await hostSeesGuestLeave;
            removedGuest.peer_id.should.equal(guestIdBeforeLeave);

            // Guest rejoins the same room link
            guest = await connectSocket();
            const nameCheck = await new Promise((resolve) => {
                guest.emit(
                    'data',
                    { room_id: room, peer_id: guest.id, peer_name: 'GuestUser', method: 'checkPeerName', params: {} },
                    resolve
                );
            });
            nameCheck.should.be.false();

            const hostSeesGuest2 = onceEvent(host, 'addPeer');
            const gJoin2 = await joinAndCollect(guest, {
                channel: room,
                peer_uuid: 'sync-guest-uuid',
                peer_name: 'GuestUser',
                peer_token: false,
            });
            const hAdd2 = await hostSeesGuest2;
            gJoin2.info.peers_count.should.equal(2);
            gJoin2.addPeers.length.should.equal(1);
            gJoin2.addPeers[0].peer_id.should.equal(host.id);
            Object.keys(gJoin2.addPeers[0].peers).should.containDeep([host.id, guest.id]);
            hAdd2.peer_id.should.equal(guest.id);
            Object.keys(hAdd2.peers).should.containDeep([host.id, guest.id]);

            // Host leaves while guest stays, then host rejoins the same room link
            const hostIdBeforeLeave = host.id;
            const guestSeesHostLeave = onceEvent(guest, 'removePeer');
            host.close();
            const removedHost = await guestSeesHostLeave;
            removedHost.peer_id.should.equal(hostIdBeforeLeave);

            host = await connectSocket(hostCookie);
            const guestSeesHost2 = onceEvent(guest, 'addPeer');
            const hJoin2 = await joinAndCollect(host, {
                channel: room,
                peer_uuid: 'sync-host-uuid',
                peer_name: 'HostUser',
                peer_token: hostToken,
            });
            const gAdd2 = await guestSeesHost2;
            hJoin2.info.peers_count.should.equal(2);
            hJoin2.info.peer_role.should.equal('host');
            hJoin2.info.peer_avatar.should.equal('/images/yfm-host-avatar.png');
            hJoin2.addPeers.length.should.equal(1);
            hJoin2.addPeers[0].peer_id.should.equal(guest.id);
            gAdd2.peer_id.should.equal(host.id);
            gAdd2.peers[host.id].peer_avatar.should.equal('/images/yfm-host-avatar.png');
        } finally {
            host?.close();
            guest?.close();
        }
    });

    it('creates remote peer tiles upfront, attaches offer handler before data channels, and preserves host video/avatar in client.js', () => {
        const clientSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'client.js'), 'utf-8');
        const addPeerStart = clientSource.indexOf('async function handleAddPeer(config)');
        const addPeerEnd = clientSource.indexOf('function emitMyPeerProfile()');
        const addPeerBody = clientSource.slice(addPeerStart, addPeerEnd);

        addPeerBody.indexOf('await handleRtcOffer(peer_id)').should.be.lessThan(
            addPeerBody.indexOf('await handleRTCDataChannels(peer_id)')
        );
        addPeerBody.should.containEql("if (!getId(`${peer_id}___video`))");
        addPeerBody.should.containEql("await loadRemoteMediaStream(new MediaStream(), peers, peer_id, 'video')");

        clientSource.should.containEql('const inbound = event.streams?.[0] || new MediaStream([event.track]);');
        clientSource.should.containEql("if (element === 'video') allPeers[peer_id]['peer_video_status'] = !!status;");

        const serverInfoStart = clientSource.indexOf('function handleServerInfo(config)');
        const serverInfoEnd = clientSource.indexOf('function handleUnauthorized()');
        const serverInfoBody = clientSource.slice(serverInfoStart, serverInfoEnd);
        serverInfoBody.should.containEql('emitMyPeerProfile();');

        const peerNameStart = clientSource.indexOf('function handlePeerName(config)');
        const peerNameEnd = clientSource.indexOf('async function emitPeerStatus(');
        const peerNameBody = clientSource.slice(peerNameStart, peerNameEnd);
        peerNameBody.should.containEql('existingAvatar && isValidAvatarURL(existingAvatar)');
    });
});
