/*
http://patorjk.com/software/taag/#p=display&f=ANSI%20Regular&t=Server

███████ ███████ ██████  ██    ██ ███████ ██████  
██      ██      ██   ██ ██    ██ ██      ██   ██ 
███████ █████   ██████  ██    ██ █████   ██████  
     ██ ██      ██   ██  ██  ██  ██      ██   ██ 
███████ ███████ ██   ██   ████   ███████ ██   ██                                           

dependencies: {
    @mattermost/client      : https://www.npmjs.com/package/@mattermost/client
    @ngrok/ngrok            : https://www.npmjs.com/package/@ngrok/ngrok
    @sentry/node            : https://www.npmjs.com/package/@sentry/node
    axios                   : https://www.npmjs.com/package/axios
    chokidar                : https://www.npmjs.com/package/chokidar
    colors                  : https://www.npmjs.com/package/colors
    compression             : https://www.npmjs.com/package/compression
    cors                    : https://www.npmjs.com/package/cors
    crypto-js               : https://www.npmjs.com/package/crypto-js
    dompurify               : https://www.npmjs.com/package/dompurify
    dotenv                  : https://www.npmjs.com/package/dotenv
    express                 : https://www.npmjs.com/package/express
    express-openid-connect  : https://www.npmjs.com/package/express-openid-connect
    he                      : https://www.npmjs.com/package/he
    helmet                  : https://www.npmjs.com/package/helmet
    httpolyglot             : https://www.npmjs.com/package/httpolyglot
    jsdom                   : https://www.npmjs.com/package/jsdom
    jsonwebtoken            : https://www.npmjs.com/package/jsonwebtoken
    js-yaml                 : https://www.npmjs.com/package/js-yaml
    nodemailer              : https://www.npmjs.com/package/nodemailer
    openai                  : https://www.npmjs.com/package/openai
    qs                      : https://www.npmjs.com/package/qs
    socket.io               : https://www.npmjs.com/package/socket.io
    swagger-ui-express      : https://www.npmjs.com/package/swagger-ui-express
    uuid                    : https://www.npmjs.com/package/uuid
}
*/

/**
 * MiroTalk P2P - Server component
 *
 * @link    GitHub: https://github.com/miroslavpejic85/mirotalk
 * @link    Official Live demo: https://p2p.mirotalk.com
 * @license For open source use: AGPLv3
 * @license For commercial use or closed source, contact us at license.mirotalk@gmail.com or purchase directly from CodeCanyon
 * @license CodeCanyon: https://codecanyon.net/item/mirotalk-p2p-webrtc-realtime-video-conferences/38376661
 * @author  Miroslav Pejic - miroslav.pejic.85@gmail.com
 * @version 2.0.11
 *
 */

'use strict'; // https://www.w3schools.com/js/js_strict.asp

require('dotenv').config();

const { auth, requiresAuth } = require('express-openid-connect');
const { Server } = require('socket.io');
const httpolyglot = require('httpolyglot');
const compression = require('compression');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const jwt = require('jsonwebtoken');
const app = express();
const fs = require('fs');
const checkXSS = require('./xss.js');
const ServerApi = require('./api');
const MattermostController = require('./mattermost');
const Validate = require('./validate');
const HtmlInjector = require('./htmlInjector');
const Host = require('./host');
const { ScheduledMeetingsStore } = require('./scheduledMeetings');
const Logs = require('./logs');
const { applyEmbedHeaders, embedAllowedOrigins, embedCsp } = require('./middleware/embedHeaders');
const log = new Logs('server');

// Central configuration (reads .env via dotenv internally)
const config = require('./config');

// Email alerts and notifications
const nodemailer = require('./lib/nodemailer');

const packageJson = require('../../package.json');

// Login attempts limit
const rateLimit = require('express-rate-limit');
const maxAttempts = config.host.maxLoginAttempts;
const minBlockTime = config.host.minLoginBlockTime; // in minutes
const loginLimiter = rateLimit({
    windowMs: minBlockTime * 60 * 1000, // 15 minutes default
    max: maxAttempts,
    message: {
        message: `Too many login attempts. Please try again after ${minBlockTime} minute${minBlockTime == 1 ? '' : 's'}.`,
    },
    // Throttle by client IP only. A client-supplied username can be varied per
    // request to get a fresh bucket, defeating the login lockout entirely.
    keyGenerator: (req) => getIP(req),
});

const port = config.server.port;
const host = config.server.host;

const authHost = new Host(); // Authenticated IP by Login

// Define paths to the SSL key and certificate files
const keyPath = path.join(__dirname, '../ssl/key.pem');
const certPath = path.join(__dirname, '../ssl/cert.pem');

// Read SSL key and certificate files securely
const options = {
    key: fs.readFileSync(keyPath, 'utf-8'),
    cert: fs.readFileSync(certPath, 'utf-8'),
};

// Server both http and https
const server = httpolyglot.createServer(options, app);

// Handle client errors (malformed/incomplete HTTP requests) gracefully
server.on('clientError', (err, socket) => {
    err.code === 'HPE_HEADER_OVERFLOW' || err.message === 'Parse Error'
        ? log.warn('Client HTTP parse error', { error: err.message, code: err.code })
        : log.warn('Client connection error', { error: err.message, code: err.code });
    if (socket && !socket.destroyed) {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    }
});

// Trust Proxy
const trustProxy = config.server.trustProxy;

// Cors
const corsOptions = {
    origin: config.cors.origin,
    methods: config.cors.methods,
};

/*  
    Set maxHttpBufferSize from 1e6 (1MB) to 1e7 (10MB)
*/
const io = new Server({
    maxHttpBufferSize: 1e7,
    transports: ['websocket'],
    cors: corsOptions,
}).listen(server);

// console.log(io);

// Host protection (disabled by default)
const hostCfg = {
    protected: config.host.protected,
    user_auth: config.host.userAuth,
    users: config.host.users,
    authenticated: !config.host.protected,
    maxRoomParticipants: config.host.maxRoomParticipants,
    showActiveRooms: config.host.showActiveRooms,
};

// Validate host user passwords if host protection or user authentication is enabled
if (
    (hostCfg.protected || hostCfg.user_auth) &&
    (!Array.isArray(hostCfg.users) || hostCfg.users.some((user) => !user || !Validate.isValidPassword(user.password)))
) {
    throw new Error('HOST_USERS passwords must contain between 1 and 36 characters');
}

// JWT config
const jwtCfg = {
    JWT_KEY: config.jwt.key,
    JWT_EXP: config.jwt.exp,
};

// Room presenters
const roomPresenters = config.presenters;

// Swagger config
const yaml = require('js-yaml');
const swaggerUi = require('swagger-ui-express');
const swaggerDocument = yaml.load(fs.readFileSync(path.join(__dirname, '/../api/swagger.yaml'), 'utf8'));

// Api config
const { v4: uuidV4 } = require('uuid');
const apiBasePath = '/api/v1'; // api endpoint path
const api_docs = host + apiBasePath + '/docs'; // api docs
const api_key_secret = config.api.keySecret;
const api_disabled = config.api.disabled;

// Ngrok config
const ngrok = require('@ngrok/ngrok');
const ngrokEnabled = config.ngrok.enabled;
const ngrokAuthToken = config.ngrok.authToken;

// Handle WebHook
const webhook = {
    enabled: config.webhook?.enabled || false,
    url: config.webhook?.url || 'http://localhost:8888/webhook-endpoint',
};

// Stun (https://bloggeek.me/webrtcglossary/stun/)
// Turn (https://bloggeek.me/webrtcglossary/turn/)
const iceServers = [];
const stunServerUrl = config.webrtc.stun.url;
const turnServerUrl = config.webrtc.turn.url;
const turnServerUsername = config.webrtc.turn.username;
const turnServerCredential = config.webrtc.turn.credential;
const stunServerEnabled = config.webrtc.stun.enabled;
const turnServerEnabled = config.webrtc.turn.enabled;
// Stun is mandatory for not internal network
if (stunServerEnabled && stunServerUrl) iceServers.push({ urls: stunServerUrl });
// Turn is recommended if direct peer to peer connection is not possible
if (turnServerEnabled && turnServerUrl && turnServerUsername && turnServerCredential) {
    iceServers.push({ urls: turnServerUrl, username: turnServerUsername, credential: turnServerCredential });
}

// Test Stun and Turn connection with query params
// const testStunTurn = host + '/icetest?iceServers=' + JSON.stringify(iceServers);
const testStunTurn = host + '/icetest';

// IP Lookup
const IPLookupEnabled = config.ipLookup.enabled;

// Survey URL
const surveyEnabled = config.survey.enabled;
const surveyURL = config.survey.url;

// Redirect URL
const redirectEnabled = config.redirect.enabled;
const redirectURL = config.redirect.url;

// Sentry config
const Sentry = require('@sentry/node');
const sentryEnabled = config.sentry.enabled;
const sentryDSN = config.sentry.dsn;
const sentryTracesSampleRate = config.sentry.tracesSampleRate;

// Slack API
const CryptoJS = require('crypto-js');
const qS = require('qs');
const slackEnabled = config.slack.enabled;
const slackSigningSecret = config.slack.signingSecret;

// Setup sentry client
if (sentryEnabled && typeof sentryDSN === 'string' && sentryDSN.trim()) {
    log.info('Sentry monitoring started...');

    Sentry.init({
        dsn: sentryDSN,
        tracesSampleRate: sentryTracesSampleRate,
    });

    const logLevels = config.sentry.logLevels;

    const stripAnsi = (str) => (typeof str === 'string' ? str.replace(/\u001b\[[0-9;]*m/g, '') : str);

    const originalConsole = {};
    logLevels.forEach((level) => {
        originalConsole[level] = console[level];
        console[level] = function (...args) {
            const cleanArgs = args.map(stripAnsi);
            switch (level) {
                case 'warn':
                    Sentry.captureMessage(cleanArgs.join(' '), 'warning');
                    break;
                case 'error':
                    args[0] instanceof Error
                        ? Sentry.captureException(args[0])
                        : Sentry.captureException(new Error(cleanArgs.join(' ')));
                    break;
            }
            originalConsole[level].apply(console, args);
        };
    });

    // log.error('Sentry error', { foo: 'bar' });
    // log.warn('Sentry warning');
}

// OpenAI/ChatGPT
let chatGPT;
const configChatGPT = config.chatGPT || {};
if (configChatGPT.enabled) {
    if (configChatGPT.apiKey) {
        const { OpenAI } = require('openai');
        const configuration = {
            basePath: configChatGPT.basePath,
            apiKey: configChatGPT.apiKey,
        };
        chatGPT = new OpenAI(configuration);
    } else {
        log.warning('ChatGPT seems enabled, but you missing the apiKey!');
    }
}

// Whisper Speech-to-Text (OpenAI-compatible, server-side transcription).
// Whisper is an asynchronous SIDE-CHANNEL: it transcribes short audio segments
// sent by the browser and returns text. It is intentionally NOT part of the
// WebRTC media path, so it can never block, delay or modify peer audio/video.
const configWhisper = config.whisper || {};
const whisperLib = require('./lib/whisper');
if (configWhisper.enabled) {
    log.info('Whisper transcription enabled', {
        basePath: configWhisper.basePath,
        model: configWhisper.model,
        language: configWhisper.language || 'auto',
        segmentSeconds: configWhisper.segmentSeconds,
    });
}

// IP Whitelist
const ipWhitelist = config.ipWhitelist;

// OIDC - Open ID Connect
const OIDC = config.oidc;

// Custom middleware function for OIDC authentication
function OIDCAuth(req, res, next) {
    if (OIDC.enabled) {
        function handleHostProtected(req) {
            if (!hostCfg.protected) return;

            const ip = authHost.getIP(req);
            hostCfg.authenticated = true;
            authHost.setAuthorizedIP(ip, true);
            // Check...
            log.debug('OIDC ------> Host protected', {
                authenticated: hostCfg.authenticated,
                authorizedIPs: authHost.getAuthorizedIPs(),
            });
        }

        if (req.oidc.isAuthenticated()) {
            log.debug('OIDC ------> User already Authenticated');
            handleHostProtected(req);
            return next();
        }

        // Apply requiresAuth() middleware conditionally
        requiresAuth()(req, res, function () {
            log.debug('OIDC ------> requiresAuth');
            // Check if user is authenticated
            if (req.oidc.isAuthenticated()) {
                log.debug('[OIDC] ------> User isAuthenticated');
                handleHostProtected(req);
                next();
            } else {
                // User is not authenticated
                res.status(401).send('Unauthorized');
            }
        });
    } else {
        next();
    }
}

// Mattermost config
const mattermostCfg = {
    enabled: config.mattermost.enabled,
    server_url: config.mattermost.serverUrl,
    username: config.mattermost.username,
    password: config.mattermost.password,
    token: config.mattermost.token,
    roomTokenExpire: config.mattermost.roomTokenExpire,
    encryptionKey: config.jwt.key,
    security: hostCfg.protected || OIDC.enabled,
    api_disabled: api_disabled,
};

// stats configuration
const statsData = config.stats;

// directory
const dir = {
    public: path.join(__dirname, '../../', 'public'),
};
// html views
const views = {
    client: path.join(__dirname, '../../', 'public/views/client.html'),
    landing: path.join(__dirname, '../../', 'public/views/landing.html'),
    login: path.join(__dirname, '../../', 'public/views/login.html'),
    newCall: path.join(__dirname, '../../', 'public/views/newcall.html'),
    notFound: path.join(__dirname, '../../', 'public/views/404.html'),
    privacy: path.join(__dirname, '../../', 'public/views/privacy.html'),
    activeRooms: path.join(__dirname, '../../', 'public/views/activeRooms.html'),
    customizeRoom: path.join(__dirname, '../../', 'public/views/customizeRoom.html'),
    schedule: path.join(__dirname, '../../', 'public/views/schedule.html'),
    stunTurn: path.join(__dirname, '../../', 'public/views/testStunTurn.html'),
    waitingRoom: path.join(__dirname, '../../', 'public/views/waitingRoom.html'),
};

// Branding configuration
const brandHtmlInjection = config.brand?.htmlInjection ?? true;

// File to cache and inject custom HTML data like OG tags and any other elements.
const filesPath = [
    views.landing,
    views.newCall,
    views.client,
    views.login,
    views.activeRooms,
    views.customizeRoom,
    views.schedule,
    views.waitingRoom,
];
const htmlInjector = new HtmlInjector(filesPath, config.brand || null);
const scheduledMeetings = new ScheduledMeetingsStore();

const channels = {}; // collect channels
const sockets = {}; // collect sockets
const peers = {}; // collect peers info grp by channels
const presenters = {}; // collect presenters grp by channels
const wbLocks = {}; // server-authoritative whiteboard lock state grp by channels
const wbParticipantNames = {}; // presenter-controlled whiteboard participant attribution state grp by channels
const roomMediaPermissions = {}; // server-authoritative default mic/cam permissions grp by channels
const videoTextAnnotations = {}; // persistent screen text annotation state grp by channels
const videoDrawingAnnotations = {}; // persistent screen drawing annotation state grp by channels

const roomMetaKeys = new Set(['lock', 'password', 'joinLock']);
const roomRoleHistory = {}; // { [channel]: { byUuid: Map, byUser: Map, scheduledHostRole: object|null, updatedAt: number } }
const ROLE_HISTORY_TTL_MS = 24 * 60 * 60 * 1000;

function getRoomRoleHistory(channel) {
    const now = Date.now();
    if (!roomRoleHistory[channel]) {
        roomRoleHistory[channel] = {
            byUuid: new Map(),
            byUser: new Map(),
            scheduledHostRole: null,
            updatedAt: now,
        };
    } else {
        roomRoleHistory[channel].updatedAt = now;
    }
    return roomRoleHistory[channel];
}

function pruneStaleRoomRoleHistory() {
    const now = Date.now();
    for (const [ch, entry] of Object.entries(roomRoleHistory)) {
        if (!(ch in peers) && now - (entry?.updatedAt || 0) > ROLE_HISTORY_TTL_MS) {
            delete roomRoleHistory[ch];
        }
    }
}

function recordPeerRoleHistory(channel, { peerUuid, username, isScheduledHost, role, forceUserUpdate = false }) {
    const history = getRoomRoleHistory(channel);
    if (peerUuid && typeof peerUuid === 'string') {
        if (role) {
            history.byUuid.set(peerUuid, { ...role });
        } else {
            history.byUuid.delete(peerUuid);
        }
    }
    if (username && typeof username === 'string') {
        if (role) {
            const existingUserRole = history.byUser.get(username);
            if (forceUserUpdate || !existingUserRole || role.is_host) {
                history.byUser.set(username, { ...role });
            }
        } else if (forceUserUpdate) {
            history.byUser.delete(username);
        }
    }
    if (isScheduledHost) {
        if (role) {
            history.scheduledHostRole = { ...role };
        } else if (forceUserUpdate) {
            history.scheduledHostRole = null;
        }
    }
}

function getPeerCount(roomId) {
    if (!peers[roomId]) return 0;
    return Object.keys(peers[roomId]).filter((k) => !roomMetaKeys.has(k)).length;
}

app.set('trust proxy', trustProxy); // Enables trust for proxy headers (e.g., X-Forwarded-For) based on the trustProxy setting

// Guardrail: IP_WHITELIST_ENABLED=true without TRUST_PROXY=true is almost always a
// misconfiguration. Refuse to start unless explicitly acknowledged via
// IP_WHITELIST_ALLOW_UNTRUSTED_PROXY=true (then only the direct socket IP is matched).
if (ipWhitelist.enabled && !trustProxy) {
    const optIn = String(process.env.IP_WHITELIST_ALLOW_UNTRUSTED_PROXY || '').toLowerCase() === 'true';
    if (!optIn) {
        log.error(
            'IP_WHITELIST_ENABLED=true requires TRUST_PROXY=true so that the real client IP can be resolved from a trusted reverse proxy. ' +
                'Without it, X-Forwarded-For is attacker-controlled and the allow-list can be bypassed. ' +
                'If this instance has no proxy in front and you understand that only direct socket addresses will be evaluated, ' +
                'set IP_WHITELIST_ALLOW_UNTRUSTED_PROXY=true to acknowledge.',
            { trustProxy, ipWhitelist }
        );
        process.exit(1);
    }
    log.warn(
        'IP_WHITELIST_ENABLED=true with TRUST_PROXY=false (acknowledged): X-Forwarded-For will be ignored and only the direct socket address is checked.'
    );
}

app.use(helmet.noSniff()); // Enable content type sniffing prevention
app.use(applyEmbedHeaders); // Apply iframe embedding restrictions (CSP frame-ancestors / X-Frame-Options)

// Use all static files from the public folder
const staticOptions = {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.js')) {
            res.setHeader('Content-Type', 'application/javascript');
        }
        // Add other headers if needed...
    },
};

// Block direct static access to raw HTML templates under /views
app.use(['/views', '/mattermost/views'], (req, res) => {
    return res.redirect('/');
});

// Serve static files from root (/)
app.use(express.static(dir.public, staticOptions));

// Also serve the same files under /mattermost
app.use('/mattermost', express.static(dir.public, staticOptions));

app.use(cors(corsOptions)); // Enable CORS with options
app.use(compression()); // Compress all HTTP responses using GZip
app.use(express.json()); // Parse JSON bodies
app.use(express.urlencoded({ extended: false })); // Parse URL-encoded bodies
app.use(apiBasePath + '/docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument)); // api docs

// Restrict access to specified IP
app.use((req, res, next) => {
    if (!ipWhitelist.enabled) return next();
    const clientIP = getIP(req);
    log.debug('Check IP', clientIP);
    if (ipWhitelist.allowed.includes(clientIP)) {
        next();
    } else {
        log.info('Forbidden: Access denied from this IP address', { clientIP: clientIP });
        res.status(403).json({ error: 'Forbidden', message: 'Access denied from this IP address.' });
    }
});

app.use((req, res, next) => {
    const ipAddress = getIP(req);
    log.debug('New request:', {
        ip: ipAddress,
        method: req.method,
        path: req.originalUrl,
        body: req.body,
        //headers: req.headers,
    });
    next();
});

// Mattermost
const mattermost = new MattermostController(app, mattermostCfg, htmlInjector, views.client);

// Remove trailing slashes in url handle bad requests
app.use((err, req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
        log.error('Request Error', {
            header: req.headers,
            body: req.body,
            error: err.message,
        });
        return res.status(400).send({ status: 400, message: 'Invalid JSON' }); // Bad request
    }
    if (req.path.substr(-1) === '/' && req.path.length > 1) {
        let query = req.url.slice(req.path.length);
        res.redirect(301, req.path.slice(0, -1) + query);
    } else {
        next();
    }
});

// OpenID Connect - Cache auth() middleware instead of re-creating per request
if (OIDC.enabled) {
    if (OIDC.baseUrlDynamic) {
        // Build an allowlist of origins permitted to be used as the OIDC baseURL.
        // This prevents Host-header injection from rewriting the redirect_uri
        // (see: https://portswigger.net/web-security/host-header).
        // Sources, in order of precedence:
        //   1. config.oidc.allowedDynamicBaseURLs (string[] of full origins)
        //   2. config.oidc.config.baseURL (always trusted)
        const configuredAllowlist = Array.isArray(OIDC.allowedDynamicBaseURLs) ? OIDC.allowedDynamicBaseURLs : [];
        const allowedOrigins = new Set(
            [OIDC.config?.baseURL, ...configuredAllowlist]
                .filter(Boolean)
                .map((u) => {
                    try {
                        return new URL(u).origin;
                    } catch {
                        return null;
                    }
                })
                .filter(Boolean)
        );

        // Cache a middleware instance per host
        const authMiddlewareCache = new Map();

        app.use((req, res, next) => {
            const host = req.headers.host;
            const protocol = req.protocol === 'https' ? 'https' : 'http';
            const cacheKey = `${protocol}://${host}`;

            // Reject Host headers that are not in the configured allowlist.
            // Without this, an attacker can force the OIDC library to emit a
            // redirect_uri pointing to an attacker-controlled domain.
            if (!allowedOrigins.has(cacheKey)) {
                log.warn('OIDC Host header not in allowlist - rejecting request', {
                    host,
                    origin: cacheKey,
                    allowed: [...allowedOrigins],
                });
                return res.status(400).send('Bad Request: invalid Host header');
            }

            if (!authMiddlewareCache.has(cacheKey)) {
                const config = { ...OIDC.config, baseURL: cacheKey };
                authMiddlewareCache.set(cacheKey, auth(config));
            }

            try {
                authMiddlewareCache.get(cacheKey)(req, res, next);
            } catch (err) {
                log.error('OIDC Auth Middleware Error', err);
                process.exit(1);
            }
        });
    } else {
        // Static baseURL: create the middleware once
        app.use(auth(OIDC.config));
    }
}

// Route to display user information
app.get('/profile', OIDCAuth, (req, res) => {
    if (OIDC.enabled) {
        log.debug('OIDC User profile requested', req.oidc.user);
        return res.json(req.oidc.user); // Send user information as JSON
    }
    return res.json({ profile: false });
});

// Authentication Callback Route
app.get('/auth/callback', (req, res, next) => {
    next(); // Let express-openid-connect handle this route
});

// Logout Route
app.get('/logout', (req, res) => {
    clearAuthCookie(res);
    if (OIDC.enabled) {
        //
        if (hostCfg.protected) {
            const ip = authHost.getIP(req);
            if (authHost.isAuthorizedIP(ip)) {
                authHost.deleteIP(ip);
            }
            hostCfg.authenticated = false;
            //
            log.debug('[OIDC] ------> Logout', {
                authenticated: hostCfg.authenticated,
                authorizedIPs: authHost.getAuthorizedIPs(),
            });
        }
        req.logout(); // Logout user
    } else if (hostCfg.protected) {
        const ip = authHost.getIP(req);
        if (ip && authHost.isAuthorizedIP(ip)) {
            authHost.deleteIP(ip);
        }
        hostCfg.authenticated = false;
        return res.redirect('/login');
    }
    res.redirect('/'); // Redirect to the home page after logout
});

// Auth status endpoint for client UI
app.get('/auth/status', async (req, res) => {
    const authenticated = hostCfg.protected ? await isAuthenticatedRequest(req) : true;
    res.status(200).json({
        protected: Boolean(hostCfg.protected),
        authenticated: Boolean(authenticated),
    });
});

// main page
app.get('/', OIDCAuth, async (req, res) => {
    if (!OIDC.enabled && hostCfg.protected && !(await isAuthenticatedRequest(req))) {
        return res.redirect('/login');
    }
    return htmlInjector.injectHtml(views.landing, res);
});

// set new room name and join
app.get('/newcall', OIDCAuth, async (req, res) => {
    if (!OIDC.enabled && hostCfg.protected && !(await isAuthenticatedRequest(req))) {
        return res.redirect('/login?redirect=' + encodeURIComponent('/newcall'));
    }
    return htmlInjector.injectHtml(views.newCall, res);
});

// Get Active rooms
app.get('/activeRooms', OIDCAuth, async (req, res) => {
    if (!OIDC.enabled && hostCfg.protected && !(await isAuthenticatedRequest(req))) {
        return res.redirect('/login?redirect=' + encodeURIComponent('/activeRooms'));
    }
    return htmlInjector.injectHtml(views.activeRooms, res);
});

// Get Custom room
app.get('/customizeRoom', OIDCAuth, async (req, res) => {
    if (!OIDC.enabled && hostCfg.protected && !(await isAuthenticatedRequest(req))) {
        return res.redirect('/login?redirect=' + encodeURIComponent('/customizeRoom'));
    }
    return htmlInjector.injectHtml(views.customizeRoom, res);
});

// Schedule Meeting page
app.get('/schedule', OIDCAuth, async (req, res) => {
    if (!OIDC.enabled && hostCfg.protected && !(await isAuthenticatedRequest(req))) {
        return res.redirect('/login?redirect=' + encodeURIComponent('/schedule'));
    }
    return htmlInjector.injectHtml(views.schedule, res);
});

// Short link redirect for scheduled meetings
app.get('/m/:shortCode', (req, res) => {
    const { shortCode } = checkXSS(req.params);
    const meeting = scheduledMeetings.getByShortCode(shortCode);
    if (!meeting) {
        return res.status(404).sendFile(views.notFound);
    }
    const queryIndex = req.originalUrl.indexOf('?');
    const querySuffix = queryIndex !== -1 ? req.originalUrl.slice(queryIndex) : '';
    return res.redirect(`/join/${encodeURIComponent(meeting.roomId)}${querySuffix}`);
});

// Public schedule status metadata for waiting room
app.get('/api/schedule/public/:roomId', (req, res) => {
    const { roomId } = checkXSS(req.params);
    if (!roomId || !Validate.isValidRoomName(roomId)) {
        return res.status(400).json({ scheduled: false });
    }
    const meeting = scheduledMeetings.getByRoomId(roomId);
    if (!meeting) {
        return res.status(200).json({ scheduled: false, serverNowMs: Date.now() });
    }
    return res.status(200).json(scheduledMeetings.toPublicMetadata(meeting));
});

// List scheduled meetings
app.get('/api/schedule', async (req, res) => {
    const identity = await getAuthenticatedIdentity(req);
    if ((OIDC.enabled || hostCfg.protected) && !identity.authenticated) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    const baseUrl = getRequestOrigin(req);
    const nowMs = Date.now();
    const list = scheduledMeetings
        .list({ createdBy: identity.authenticated && identity.username ? identity.username : null })
        .map((meeting) => {
            const shortUrl = `${baseUrl}/m/${meeting.shortCode}`;
            const directUrl = `${baseUrl}/join/${encodeURIComponent(meeting.roomId)}`;
            const hostStartUrl = hostCfg.protected
                ? shortUrl
                : `${shortUrl}?hostKey=${encodeURIComponent(meeting.hostSecret)}`;
            return {
                ...scheduledMeetings.toPublicMetadata(meeting, nowMs),
                id: meeting.id,
                createdAt: meeting.createdAt,
                createdBy: meeting.createdBy,
                shortUrl,
                directUrl,
                hostStartUrl,
                invitationMessage: scheduledMeetings.buildInvitationMessage(meeting, shortUrl),
                isActive: Object.prototype.hasOwnProperty.call(peers, meeting.roomId),
            };
        });
    return res.status(200).json({ meetings: list, serverNowMs: nowMs });
});

// Create a scheduled meeting
app.post('/api/schedule', async (req, res) => {
    const identity = await getAuthenticatedIdentity(req);
    if ((OIDC.enabled || hostCfg.protected) && !identity.authenticated) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const meeting = scheduledMeetings.create({
            ...body,
            createdBy: identity.username || null,
        });
        setHostKeyCookie(res, req, meeting.roomId, meeting.hostSecret);
        const baseUrl = getRequestOrigin(req);
        const shortUrl = `${baseUrl}/m/${meeting.shortCode}`;
        const directUrl = `${baseUrl}/join/${encodeURIComponent(meeting.roomId)}`;
        const hostStartUrl = hostCfg.protected
            ? shortUrl
            : `${shortUrl}?hostKey=${encodeURIComponent(meeting.hostSecret)}`;
        const invitationMessage = scheduledMeetings.buildInvitationMessage(meeting, shortUrl);
        return res.status(201).json({
            meeting: {
                ...scheduledMeetings.toPublicMetadata(meeting),
                id: meeting.id,
                createdAt: meeting.createdAt,
                createdBy: meeting.createdBy,
            },
            shortUrl,
            directUrl,
            hostStartUrl,
            invitationMessage,
        });
    } catch (err) {
        return res.status(400).json({ error: err.message || 'Unable to schedule meeting.' });
    }
});

// Delete a scheduled meeting (supports both DELETE and POST for strict CORS proxies)
async function handleDeleteScheduledMeeting(req, res) {
    const identity = await getAuthenticatedIdentity(req);
    if ((OIDC.enabled || hostCfg.protected) && !identity.authenticated) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    const { id } = checkXSS(req.params);
    const meeting = scheduledMeetings.getById(id);
    if (!meeting) {
        return res.status(404).json({ error: 'Scheduled meeting not found.' });
    }
    if (meeting.createdBy && identity.username && meeting.createdBy !== identity.username) {
        return res.status(403).json({ error: 'Forbidden' });
    }
    scheduledMeetings.delete(id);
    return res.status(200).json({ success: true });
}
app.delete('/api/schedule/:id', handleDeleteScheduledMeeting);
app.post('/api/schedule/:id/delete', handleDeleteScheduledMeeting);

// Get stats endpoint
app.get('/stats', (req, res) => {
    //log.debug('Send stats', statsData);
    res.send(statsData);
});

// MiroTalk P2P documentation
app.get(['/about'], (req, res) => {
    res.redirect(301, 'https://docs.mirotalk.com/mirotalk-p2p/');
});

// privacy policy
app.get(['/privacy'], (req, res) => {
    res.sendFile(views.privacy);
});

// test Stun and Turn connections
app.get(['/icetest'], (req, res) => {
    if (Object.keys(req.query).length > 0) {
        log.debug('Request Query', req.query);
    }
    res.sendFile(views.stunTurn);
});

// Check if room active (exists)
app.post('/isRoomActive', async (req, res) => {
    const { roomId } = checkXSS(req.body);
    if (!roomId) {
        return res.status(400).json({ message: 'Unauthorized' });
    }

    const scheduledMeeting = scheduledMeetings.getByRoomId(roomId);
    if (scheduledMeeting) {
        const nowMs = Date.now();
        const beforeStartTime = scheduledMeetings.isBeforeStartTime(scheduledMeeting, nowMs);
        const isHost = await isScheduledMeetingHost(req, scheduledMeeting);
        const publicMeta = scheduledMeetings.toPublicMetadata(scheduledMeeting, nowMs);

        if (beforeStartTime && !isHost) {
            return res.status(200).json({ message: false, ...publicMeta });
        }

        if (hostCfg.protected || hostCfg.user_auth || OIDC.enabled) {
            const roomActive = Object.prototype.hasOwnProperty.call(peers, roomId);
            if (roomActive) log.debug('isRoomActive', { roomId, roomActive });
            return res.status(200).json({ message: roomActive, ...publicMeta });
        }

        return res.status(200).json({ message: true, ...publicMeta });
    }

    if (hostCfg.protected || hostCfg.user_auth || OIDC.enabled) {
        const roomActive = Object.prototype.hasOwnProperty.call(peers, roomId);
        if (roomActive) log.debug('isRoomActive', { roomId, roomActive });
        res.status(200).json({ message: roomActive });
    } else {
        res.status(400).json({ message: 'Unauthorized' });
    }
});

// Check if Widget room active (exists)
app.post('/isWidgetRoomActive', (req, res) => {
    const { roomId } = checkXSS(req.body);
    const roomWidgetActive =
        roomId && roomId === config.brand?.widget?.roomId && Object.prototype.hasOwnProperty.call(peers, roomId);
    log.debug('isWidgetRoomActive', { roomId, roomWidgetActive });
    res.status(200).json({ message: roomWidgetActive });
});

// Handle Direct join room with params
app.get('/join/', async (req, res) => {
    if (Object.keys(req.query).length > 0) {
        log.debug('Request Query', req.query);
        /* 
            http://localhost:3000/join?room=test&name=mirotalk&audio=1&video=1&screen=0&chat=1&notify=0&hide=0
            https://p2p.mirotalk.com/join?room=test&name=mirotalk&audio=1&video=1&screen=0&chat=1&notify=0&hide=0&duration=00:00:30
            https://mirotalk.up.railway.app/join?room=test&name=mirotalk&audio=1&video=1&screen=0&chat=1&notify=0&hide=0
        */
        const { room, name, audio, video, screen, chat, notify, hide, duration, token } = checkXSS(req.query);

        if (!room) {
            log.warn('/join/params room empty', room);
            return res.status(401).json({ message: 'Direct Room Join: Missing mandatory room parameter!' });
        }

        if (!Validate.isValidRoomName(room)) {
            return res.status(400).json({
                message: 'Invalid Room name!\nPath traversal pattern detected!',
            });
        }

        const scheduledMeeting = scheduledMeetings.getByRoomId(room);
        if (scheduledMeeting) {
            const isHost = await isScheduledMeetingHost(req, scheduledMeeting);
            if (isHost && req.query?.hostKey) {
                setHostKeyCookie(res, req, room, scheduledMeeting.hostSecret);
            }
            if (scheduledMeetings.isBeforeStartTime(scheduledMeeting) && !isHost) {
                return res.redirect(`/join/${encodeURIComponent(room)}`);
            }
        }

        const allowRoomAccess = await isAllowedRoomAccess('/join/params', req, hostCfg, peers, room);

        if (!allowRoomAccess && !token) {
            return res.status(401).json({ message: 'Direct Room Join Unauthorized' });
        }

        let peerUsername,
            peerPassword = '';
        let isPeerValid = false;
        let isPeerPresenter = false;

        if (token) {
            try {
                // Check if valid JWT token
                const validToken = await isValidToken(token);

                // Not valid token
                if (!validToken) {
                    return res.status(401).json({ message: 'Invalid Token' });
                }

                const { username, password, presenter } = checkXSS(decodeToken(token));
                // Peer credentials
                peerUsername = username;
                peerPassword = password;
                // Check if valid peer
                isPeerValid = isAuthPeer(username, password);
                // Check if presenter
                isPeerPresenter = presenter === '1' || presenter === 'true';
            } catch (err) {
                // Invalid token
                log.error('Direct Join JWT error', err.message);
                return hostCfg.protected || hostCfg.user_auth
                    ? htmlInjector.injectHtml(views.login, res)
                    : htmlInjector.injectHtml(views.landing, res);
            }
        }

        const OIDCUserAuthenticated = OIDC.enabled && req.oidc.isAuthenticated();
        const requestHostAuthenticated = hostCfg.protected && (await isAuthenticatedRequest(req));

        // Peer valid going to auth as host
        if ((hostCfg.protected && isPeerValid && isPeerPresenter && !hostCfg.authenticated) || OIDCUserAuthenticated) {
            const ip = getIP(req);
            hostCfg.authenticated = true;
            authHost.setAuthorizedIP(ip, true);
            log.debug('Direct Join user auth as host done', {
                ip: ip,
                username: peerUsername,
                password: peerPassword,
            });
        }

        // Check if peer authenticated or valid
        if (room && (!hostCfg.protected || requestHostAuthenticated || OIDCUserAuthenticated || isPeerValid)) {
            // only room mandatory
            return htmlInjector.injectHtml(views.client, res);
        } else {
            return htmlInjector.injectHtml(views.login, res);
        }
    }
});

// Join Room by id
app.get('/join/:roomId', async function (req, res) {
    //
    const { roomId } = req.params;

    if (!roomId) {
        log.warn('/join/:roomId empty', roomId);
        return res.redirect('/');
    }

    if (!Validate.isValidRoomName(roomId)) {
        log.warn('/join/:roomId invalid', roomId);
        return res.redirect('/');
    }

    const scheduledMeeting = scheduledMeetings.getByRoomId(roomId);
    if (scheduledMeeting) {
        const isHost = await isScheduledMeetingHost(req, scheduledMeeting);
        if (isHost && req.query?.hostKey) {
            setHostKeyCookie(res, req, roomId, scheduledMeeting.hostSecret);
        }
        if (scheduledMeetings.isBeforeStartTime(scheduledMeeting) && !isHost) {
            return htmlInjector.injectHtml(views.waitingRoom, res);
        }
    }

    const allowRoomAccess = await isAllowedRoomAccess('/join/:roomId', req, hostCfg, peers, roomId);

    if (allowRoomAccess) {
        htmlInjector.injectHtml(views.client, res);
    } else if (OIDC.enabled || hostCfg.protected) {
        // Guest arrived before host opened the room — show waiting page
        htmlInjector.injectHtml(views.waitingRoom, res);
    } else {
        res.redirect('/');
    }
});

// Not specified correctly the room id
app.get('/join/\\*', function (req, res) {
    res.redirect('/');
});

// Login
app.get(['/login'], async (req, res) => {
    if (hostCfg.protected || hostCfg.user_auth) {
        if (!OIDC.enabled && hostCfg.protected && !req.query.room && (await isAuthenticatedRequest(req))) {
            return res.redirect(getSafeRedirectTarget(req.query.redirect));
        }
        return htmlInjector.injectHtml(views.login, res);
    }
    res.redirect('/');
});

// Logged
app.get('/logged', async (req, res) => {
    if (!OIDC.enabled && hostCfg.protected) {
        if (await isAuthenticatedRequest(req)) {
            res.redirect(getSafeRedirectTarget(req.query.redirect));
        } else {
            res.redirect('/login');
        }
    } else {
        res.redirect('/');
    }
});

/* AXIOS */

// handle login on host protected
app.post('/login', loginLimiter, (req, res) => {
    //
    const ip = getIP(req);
    log.debug(`Request login to host from: ${ip}`, { username: req.body?.username });

    const safeBody = checkXSS(req.body) || {};
    const { username, password } = safeBody;

    if (!username || !password) {
        log.warn('Login failed: missing username or password', { ip });
        return res.status(400).json({ message: 'Missing username or password' });
    }

    if (!Validate.isValidPassword(password)) {
        log.warn('Login failed: invalid password length', { ip });
        return res.status(400).json({ message: 'Invalid password' });
    }

    const isPeerValid = isAuthPeer(username, password);

    // Peer valid going to auth as host
    if (hostCfg.protected && isPeerValid) {
        hostCfg.authenticated = true;
        authHost.setAuthorizedIP(ip, true);
        log.debug('HOST LOGIN OK', {
            ip: ip,
            authorized: authHost.isAuthorizedIP(ip),
            authorizedIps: authHost.getAuthorizedIPs(),
        });
        const token = encodeToken({ username: username, password: password, presenter: true });
        setAuthCookie(res, req, token);
        return res.status(200).json({ message: token });
    }

    // Peer auth valid
    if (isPeerValid) {
        log.debug('PEER LOGIN OK', { ip: ip, authorized: true });
        const isPresenter = roomPresenters && roomPresenters.includes(username).toString();
        const token = encodeToken({ username: username, password: password, presenter: isPresenter });
        return res.status(200).json({ message: token });
    } else {
        return res.status(401).json({ message: 'unauthorized' });
    }
});

// UI buttons configuration
app.get('/buttons', (req, res) => {
    res.status(200).json({ message: config.buttons ? config.buttons : false });
});

// UI themes configuration
app.get('/themes', (req, res) => {
    res.status(200).json({ message: config.themes ? config.themes : false });
});

// UI brand configuration
app.get('/brand', (req, res) => {
    res.status(200).json({ message: config.brand && brandHtmlInjection ? config.brand : false });
});

// Join roomId redirect to /join?room=roomId
app.get('/:roomId', (req, res) => {
    const { roomId } = checkXSS(req.params);

    if (!roomId) {
        log.warn('/:roomId empty', roomId);
        return res.redirect('/');
    }

    const scheduledByShortCode = scheduledMeetings.getByShortCode(roomId);
    if (scheduledByShortCode) {
        return res.redirect(`/m/${encodeURIComponent(scheduledByShortCode.shortCode)}`);
    }

    log.debug('Detected roomId --> redirect to /join?room=roomId');
    res.redirect(`/join/${roomId}`);
});

/**
    MiroTalk API v1
    For api docs we use: https://swagger.io/
*/

// request stats list
app.get(`${apiBasePath}/stats`, (req, res) => {
    // Check if endpoint allowed
    if (api_disabled.includes('stats')) {
        return res.status(403).json({
            error: 'This endpoint has been disabled. Please contact the administrator for further information.',
        });
    }
    // check if user was authorized for the api call
    const { host, authorization } = req.headers;
    const api = new ServerApi(host, authorization, api_key_secret);
    if (!api.isAuthorized()) {
        log.debug('MiroTalk get stats - Unauthorized', {
            header: req.headers,
            body: req.body,
        });
        return res.status(403).json({ error: 'Unauthorized!' });
    }
    // Get stats
    const { timestamp, totalRooms, totalPeers } = api.getStats(peers);
    res.json({
        success: true,
        timestamp,
        totalRooms,
        totalPeers,
    });
    // log.debug the output if all done
    log.debug('MiroTalk get stats - Authorized', {
        header: req.headers,
        body: req.body,
        timestamp,
        totalRooms,
        totalPeers,
    });
});

// request token endpoint
app.post(`${apiBasePath}/token`, (req, res) => {
    // Check if endpoint allowed
    if (api_disabled.includes('token')) {
        return res.status(403).json({
            error: 'This endpoint has been disabled. Please contact the administrator for further information.',
        });
    }
    // check if user was authorized for the api call
    const { host, authorization } = req.headers;
    const api = new ServerApi(host, authorization, api_key_secret);
    if (!api.isAuthorized()) {
        log.debug('MiroTalk get token - Unauthorized', {
            header: req.headers,
            body: req.body,
        });
        return res.status(403).json({ error: 'Unauthorized!' });
    }
    // Get Token
    const token = api.getToken(req.body);
    res.json({ token: token });
    // log.debug the output if all done
    log.debug('MiroTalk get token - Authorized', {
        header: req.headers,
        body: req.body,
        token: token,
    });
});

// request meetings list
app.get(`${apiBasePath}/meetings`, (req, res) => {
    // Check if endpoint allowed
    if (api_disabled.includes('meetings')) {
        return res.status(403).json({
            error: 'This endpoint has been disabled. Please contact the administrator for further information.',
        });
    }
    // check if user was authorized for the api call
    const { host, authorization } = req.headers;
    const api = new ServerApi(host, authorization, api_key_secret);
    if (!api.isAuthorized()) {
        log.debug('MiroTalk get meetings - Unauthorized', {
            header: req.headers,
            body: req.body,
        });
        return res.status(403).json({ error: 'Unauthorized!' });
    }
    // Get meetings
    const meetings = api.getMeetings(peers);
    res.json({ meetings: meetings });
    // log.debug the output if all done
    log.debug('MiroTalk get meetings - Authorized', {
        header: req.headers,
        body: req.body,
        meetings: meetings,
    });
});

// API request meeting room endpoint
app.post(`${apiBasePath}/meeting`, (req, res) => {
    // Check if endpoint allowed
    if (api_disabled.includes('meeting')) {
        return res.status(403).json({
            error: 'This endpoint has been disabled. Please contact the administrator for further information.',
        });
    }
    const { host, authorization } = req.headers;
    const api = new ServerApi(host, authorization, api_key_secret);
    if (!api.isAuthorized()) {
        log.debug('MiroTalk get meeting - Unauthorized', {
            header: req.headers,
            body: req.body,
        });
        return res.status(403).json({ error: 'Unauthorized!' });
    }
    const meetingURL = api.getMeetingURL();
    res.json({ meeting: meetingURL });
    log.debug('MiroTalk get meeting - Authorized', {
        header: req.headers,
        body: req.body,
        meeting: meetingURL,
    });
});

// API request join room endpoint
app.post(`${apiBasePath}/join`, (req, res) => {
    // Check if endpoint allowed
    if (api_disabled.includes('join')) {
        return res.status(403).json({
            error: 'This endpoint has been disabled. Please contact the administrator for further information.',
        });
    }
    const { host, authorization } = req.headers;
    const api = new ServerApi(host, authorization, api_key_secret);
    if (!api.isAuthorized()) {
        log.debug('MiroTalk get join - Unauthorized', {
            header: req.headers,
            body: req.body,
        });
        return res.status(403).json({ error: 'Unauthorized!' });
    }
    const joinURL = api.getJoinURL(req.body);
    res.json({ join: joinURL });
    log.debug('MiroTalk get join - Authorized', {
        header: req.headers,
        body: req.body,
        join: joinURL,
    });
});

/*
    MiroTalk Slack app v1
    https://api.slack.com/authentication/verifying-requests-from-slack
*/

// Slack request meeting room endpoint
app.post('/slack', (req, res) => {
    if (!slackEnabled) return res.end('`Under maintenance` - Please check back soon.');

    // Check if endpoint allowed
    if (api_disabled.includes('slack')) {
        return res.end('`This endpoint has been disabled`. Please contact the administrator for further information.');
    }

    log.debug('Slack', req.headers);

    if (!slackSigningSecret) return res.end('`Slack Signing Secret is empty!`');

    const slackSignature = req.headers['x-slack-signature'];
    const requestBody = qS.stringify(req.body, { format: 'RFC1738' });
    const timeStamp = req.headers['x-slack-request-timestamp'];
    const time = Math.floor(new Date().getTime() / 1000);

    // The request timestamp is more than five minutes from local time. It could be a replay attack, so let's ignore it.
    if (Math.abs(time - timeStamp) > 300) return res.end('`Wrong timestamp` - Ignore this request.');

    // Get Signature to compare it later
    const sigBaseString = 'v0:' + timeStamp + ':' + requestBody;
    const mySignature = 'v0=' + CryptoJS.HmacSHA256(sigBaseString, slackSigningSecret);

    // Valid Signature return a meetingURL
    if (mySignature == slackSignature) {
        const host = req.headers.host;
        const meetingURL = getMeetingURL(host);
        log.debug('Slack', { meeting: meetingURL });
        return res.end(meetingURL);
    }
    // Something wrong
    return res.end('`Wrong signature` - Verification failed!');
});

/**
 * Request meeting room endpoint
 * @returns  entrypoint / Room URL for your meeting.
 */
function getMeetingURL(host) {
    return 'http' + (host.includes('localhost') ? '' : 's') + '://' + host + '/join/' + uuidV4();
}

// request active rooms endpoint
app.get(`${apiBasePath}/activeRooms`, (req, res) => {
    // Check if endpoint allowed
    if (!hostCfg.showActiveRooms) {
        return res.status(403).json({
            error: 'This endpoint has been disabled. Please contact the administrator for further information.',
        });
    }
    // Public endpoint gated only by config.ui.rooms.showActive: when enabled it
    // intentionally returns the active rooms list without authorization so the
    // event-zone dashboard (/activeRooms) can display it.
    const { host } = req.headers;
    const api = new ServerApi(host);

    // Get active rooms
    const activeRooms = api.getActiveRooms(peers);
    res.json({ activeRooms: activeRooms });

    // log.debug the output if all done
    log.debug('MiroTalk get active rooms - Authorized', {
        header: req.headers,
        body: req.body,
        activeRooms: activeRooms,
    });
});

// end of MiroTalk API v1

// not match any of page before, so 404 not found
app.use((req, res) => {
    res.sendFile(views.notFound);
});

// Global error handler for URIError and other errors
app.use((err, req, res, next) => {
    if (err instanceof URIError) {
        log.warn('Malformed URI detected', {
            url: req.url,
            ip: getIP(req),
            error: err.message,
        });
        return res.status(400).send({ status: 400, message: 'Invalid URL encoding' });
    }
    // Handle other errors
    log.error('Unhandled error', {
        url: req.url,
        error: err.message,
        stack: err.stack,
    });
    res.status(500).send({ status: 500, message: 'Internal server error' });
});

/**
 * Get Server config
 * @param {string} tunnel
 * @returns server config
 */
function getServerConfig(tunnel = false) {
    return {
        // General Server Information
        server: host,
        server_tunnel: tunnel,
        trust_proxy: trustProxy,
        api_docs: api_docs,

        // Core Configurations
        jwtCfg: jwtCfg,
        cors: corsOptions,
        embed: {
            allowedOrigins: embedAllowedOrigins.length ? embedAllowedOrigins : 'any',
            csp: embedCsp ? embedCsp.csp : 'not set (embedding allowed from any origin)',
        },
        iceServers: iceServers,
        test_ice_servers: testStunTurn,
        email: nodemailer.emailCfg.alert ? nodemailer.emailCfg : false,

        // Security, Authorization, and User Management
        oidc: OIDC.enabled ? OIDC : false,
        host_protected: hostCfg.protected || hostCfg.user_auth ? hostCfg : false,
        presenters: roomPresenters,
        ip_whitelist: ipWhitelist.enabled ? ipWhitelist : false,
        api_key_secret: api_key_secret,

        // Media and Connection Settings
        turn_enabled: turnServerEnabled,
        ip_lookup_enabled: IPLookupEnabled,

        // Integrations
        chatGPT_enabled: configChatGPT.enabled ? configChatGPT : false,
        slack_enabled: slackEnabled,
        mattermost_enabled: mattermostCfg.enabled ? mattermostCfg : false,
        webhook: webhook.enabled ? webhook : false,

        // Monitoring and Logging
        sentry_enabled: sentryEnabled,
        stats: statsData.enabled ? statsData : false,

        // Ngrok Configuration
        ngrok: ngrokEnabled
            ? {
                  enabled: ngrokEnabled,
                  token: ngrokAuthToken,
              }
            : false,

        // URLs for Redirection and Survey
        survey: surveyEnabled ? surveyURL : false,
        redirect: redirectEnabled ? redirectURL : false,

        // Widget Configuration
        widget: config.brand?.widget?.enabled ? config.brand.widget : false,

        // Versions and environment information
        environment: config.server.environment,
        app_version: packageJson.version,
        node_version: process.versions.node,
    };
}

/**
 * Expose server to external with https tunnel using ngrok
 * https://ngrok.com
 */
async function ngrokStart() {
    try {
        await ngrok.authtoken(ngrokAuthToken);
        const listener = await ngrok.forward({ addr: port });
        const tunnelUrl = listener.url();
        log.info('Server config', getServerConfig(tunnelUrl));
    } catch (err) {
        log.warn('[Error] ngrokStart', err);
        await ngrok.kill();
        process.exit(1);
    }
}

/**
 * Start Local Server with ngrok https tunnel (optional)
 */
server.listen(port, null, async () => {
    log.debug(
        `%c

	███████╗██╗ ██████╗ ███╗   ██╗      ███████╗███████╗██████╗ ██╗   ██╗███████╗██████╗ 
	██╔════╝██║██╔════╝ ████╗  ██║      ██╔════╝██╔════╝██╔══██╗██║   ██║██╔════╝██╔══██╗
	███████╗██║██║  ███╗██╔██╗ ██║█████╗███████╗█████╗  ██████╔╝██║   ██║█████╗  ██████╔╝
	╚════██║██║██║   ██║██║╚██╗██║╚════╝╚════██║██╔══╝  ██╔══██╗╚██╗ ██╔╝██╔══╝  ██╔══██╗
	███████║██║╚██████╔╝██║ ╚████║      ███████║███████╗██║  ██║ ╚████╔╝ ███████╗██║  ██║
	╚══════╝╚═╝ ╚═════╝ ╚═╝  ╚═══╝      ╚══════╝╚══════╝╚═╝  ╚═╝  ╚═══╝  ╚══════╝╚═╝  ╚═╝ started...

	`,
        'font-family:monospace'
    );

    // https tunnel
    if (ngrokEnabled) {
        await ngrokStart();
    } else {
        log.info('Server config', getServerConfig());
    }

    // Warn if default secrets are still in use
    if (api_key_secret === 'mirotalkp2p_default_secret') {
        log.warn('WARNING: API_KEY_SECRET is set to the default value. Change it before deploying!');
    }
    if (jwtCfg.JWT_KEY === 'mirotalk_jwt_secret') {
        log.warn('WARNING: JWT_SECRET is set to the default value. Change it before deploying!');
    }
    if (hostCfg.protected || hostCfg.user_auth) {
        const defaultCreds = [
            { username: 'admin', password: 'admin' },
            { username: 'guest', password: 'guest' },
        ];
        const usesDefaultUsers =
            Array.isArray(hostCfg.users) &&
            hostCfg.users.some(
                (u) => u && defaultCreds.some((d) => u.username === d.username && u.password === d.password)
            );
        if (usesDefaultUsers) {
            log.warn(
                'WARNING: HOST_USERS still contains default credentials (e.g. admin/admin, guest/guest). Change them!'
            );
        }
    }
});

/**
 * On peer connected
 * Users will connect to the signaling server, after which they'll issue a "join"
 * to join a particular channel. The signaling server keeps track of all sockets
 * who are in a channel, and on join will send out 'addPeer' events to each pair
 * of users in a channel. When clients receive the 'addPeer' even they'll begin
 * setting up an RTCPeerConnection with one another. During this process they'll
 * need to relay ICECandidate information to one another, as well as SessionDescription
 * information. After all of that happens, they'll finally be able to complete
 * the peer connection and will be in streaming audio/video between eachother.
 */
io.sockets.on('connect', async (socket) => {
    log.debug('[' + socket.id + '] connection accepted', {
        host: socket.handshake.headers.host.split(':')[0],
        time: socket.handshake.time,
    });

    socket.channels = {};
    sockets[socket.id] = socket;

    const transport = socket.conn.transport.name; // in most cases, "polling"
    log.debug('[' + socket.id + '] Connection transport', transport);

    /**
     * Check upgrade transport
     */
    socket.conn.on('upgrade', () => {
        const upgradedTransport = socket.conn.transport.name; // in most cases, "websocket"
        log.debug('[' + socket.id + '] Connection upgraded transport', upgradedTransport);
    });

    /**
     * On peer disconnected
     */
    socket.on('disconnect', async (reason) => {
        removeIP(socket);
        for (let channel in socket.channels) {
            await removePeerFrom(channel, socket, reason);
        }
        log.debug('[' + socket.id + '] disconnected', { reason: reason });
        delete sockets[socket.id];
    });

    /**
     * Handle incoming data, res with a callback
     */
    socket.on('data', async (dataObj, cb) => {
        const data = checkXSS(dataObj);

        log.debug('Socket Promise', data);

        if (!Validate.isValidData(data)) return;

        //...
        const { room_id, peer_id, peer_name, method, params } = data;

        switch (method) {
            case 'checkPeerName':
                log.debug('Check if peer name exists', { peer_name: peer_name, room_id: room_id });
                for (let id in peers[room_id]) {
                    if (
                        peer_id != id &&
                        !roomMetaKeys.has(id) &&
                        sockets[id]?.connected &&
                        peers[room_id][id]?.['peer_name'] == peer_name
                    ) {
                        log.debug('Peer name found', { peer_name: peer_name, room_id: room_id });
                        cb(true);
                        break;
                    }
                }
                break;
            case 'getChatGPT':
                // https://platform.openai.com/docs/introduction
                if (!configChatGPT.enabled) return cb({ message: 'ChatGPT seems disabled, try later!' });
                // https://platform.openai.com/docs/api-reference/completions/create
                try {
                    const { time, prompt, context } = params;
                    // Add the prompt to the context
                    context.push({ role: 'user', content: prompt });

                    // Prevent memory leak: Limit context size to last 20 messages (10 exchanges)
                    const MAX_CONTEXT_MESSAGES = 20;
                    if (context.length > MAX_CONTEXT_MESSAGES) {
                        // Keep the system message (if exists) and the most recent messages
                        const systemMessage = context[0]?.role === 'system' ? [context[0]] : [];
                        const recentMessages = context.slice(-MAX_CONTEXT_MESSAGES);
                        context.length = 0; // Clear array
                        context.push(...systemMessage, ...recentMessages);
                    }

                    // Call OpenAI's API to generate response (with retry on transient 5xx errors)
                    const MAX_RETRIES = 3;
                    let completion;
                    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
                        try {
                            completion = await chatGPT.chat.completions.create({
                                model: configChatGPT.model || 'gpt-3.5-turbo',
                                messages: context,
                                max_tokens: configChatGPT.max_tokens || 1000,
                                temperature: configChatGPT.temperature || 0,
                            });
                            break; // success
                        } catch (retryError) {
                            const isTransient = retryError.status >= 500 && retryError.status < 600;
                            if (isTransient && attempt < MAX_RETRIES) {
                                const delay = Math.pow(2, attempt) * 500; // 1s, 2s backoff
                                log.warn(
                                    `ChatGPT transient error (attempt ${attempt}/${MAX_RETRIES}), retrying in ${delay}ms`,
                                    {
                                        status: retryError.status,
                                        message: retryError.message,
                                    }
                                );
                                await new Promise((resolve) => setTimeout(resolve, delay));
                            } else {
                                throw retryError;
                            }
                        }
                    }
                    // Extract message from completion
                    const message = completion.choices[0].message.content.trim();
                    // Add response to context
                    context.push({ role: 'assistant', content: message });
                    // Log conversation details
                    log.debug('ChatGPT', {
                        time: time,
                        room: room_id,
                        name: peer_name,
                        context: context,
                        contextLength: context.length,
                    });
                    // Callback response to client
                    cb({ message: message, context: context });
                } catch (error) {
                    if (error.name === 'APIError') {
                        log.error('ChatGPT', {
                            name: error.name,
                            status: error.status,
                            message: error.message,
                            code: error.code,
                            type: error.type,
                        });
                        cb({ message: error.message });
                    } else {
                        // Non-API error
                        log.error('ChatGPT', error);
                        cb({ message: error.message });
                    }
                }
                break;
            //....
            default:
                cb(false);
                break;
        }
        cb(false);
    });

    /**
     * On peer join
     */
    socket.on('join', async (cfg) => {
        // Get peer IPv4 (::1 Its the loopback address in ipv6, equal to 127.0.0.1 in ipv4)
        const peer_ip = getSocketIP(socket);

        // Get peer Geo Location
        if (IPLookupEnabled && peer_ip != '::1') {
            cfg.peer_geo = await getPeerGeoLocation(peer_ip);
        }

        // Prevent XSS injection
        const config = checkXSS(cfg);

        if (!Validate.isValidData(config)) return;

        // log.debug('Join room', config);
        log.debug('[' + socket.id + '] join ', config);

        const {
            channel,
            channel_password,
            peer_uuid,
            peer_name,
            peer_avatar,
            peer_token,
            peer_video,
            peer_audio,
            peer_video_status,
            peer_audio_status,
            peer_screen_status,
            peer_hand_status,
            peer_rec_status,
            peer_privacy_status,
            peer_info,
        } = config;

        if (!Validate.isValidRoomName(channel)) {
            log.warn('[' + socket.id + '] - Invalid room name', channel);
            return socket.emit('unauthorized');
        }

        if (channel in socket.channels) {
            return log.debug('[' + socket.id + '] [Warning] already joined', channel);
        }

        let is_presenter = true;
        let authenticatedUsername = null;

        // Is this join opening a brand new room (no presenter/host yet)? Computed from
        // current state BEFORE any room structure is created, so a rejected join never
        // leaves an empty room behind (which would otherwise make roomExist true and let
        // guests bypass host protection over the HTTP /join layer).
        const isRoomNew = !(channel in presenters) || Object.keys(presenters[channel]).length === 0;

        const cookieToken = hostCfg.protected ? getAuthTokenFromSocket(socket) : null;
        const effectiveToken = peer_token || cookieToken;

        // Auth is required when global user auth is enabled, when a token is supplied
        // (always validate it), or when host protection is on and this join would open
        // a new room. The last case stops unauthenticated Socket.IO clients from creating
        // protected rooms and becoming presenter, bypassing the HTTP login/waiting-room.
        const authRequired = hostCfg.user_auth || peer_token || (hostCfg.protected && isRoomNew);

        // User Auth required, we check if peer valid
        if (authRequired || effectiveToken) {
            // Check JWT
            if (effectiveToken) {
                try {
                    const validToken = await isValidToken(effectiveToken);

                    if (!validToken) {
                        if (authRequired) return socket.emit('unauthorized');
                    } else {
                        const { username, password, presenter } = checkXSS(decodeToken(effectiveToken));

                        const isPeerValid = isAuthPeer(username, password);

                        if (!isPeerValid) {
                            if (authRequired) return socket.emit('unauthorized');
                        } else {
                            // Presenter if token 'presenter' is '1'/'true' or first to join room
                            authenticatedUsername = username;
                            is_presenter = presenter === '1' || presenter === 'true' || isRoomNew;

                            log.debug('[' + socket.id + '] JOIN ROOM - USER AUTH check peer', {
                                ip: peer_ip,
                                peer_username: username,
                                peer_valid: isPeerValid,
                                peer_presenter: is_presenter,
                            });
                        }
                    }
                } catch (err) {
                    if (authRequired) {
                        // redirect peer to login page
                        log.error('[' + socket.id + '] [Warning] Join Room JWT error', err.message);
                        return socket.emit('unauthorized');
                    }
                }
            } else if (authRequired) {
                // redirect peer to login page
                return socket.emit('unauthorized');
            }
        }

        // Enforce scheduled start time: other participants cannot join before scheduledAt
        const scheduledMeeting = scheduledMeetings.getByRoomId(channel);
        const isScheduledHost = scheduledMeeting
            ? isScheduledMeetingHostSocket(socket, config, scheduledMeeting, authenticatedUsername)
            : false;
        if (scheduledMeeting && scheduledMeetings.isBeforeStartTime(scheduledMeeting)) {
            if (!isScheduledHost) {
                log.warn('[' + socket.id + '] - Scheduled meeting has not started yet', {
                    channel,
                    scheduledAt: scheduledMeeting.scheduledAt,
                });
                return socket.emit('meetingNotStarted', scheduledMeetings.toPublicMetadata(scheduledMeeting));
            }
        }

        // Auth passed — safe to create the room structures now
        if (!(channel in channels)) channels[channel] = {};
        if (!(channel in peers)) peers[channel] = {};
        if (!(channel in presenters)) presenters[channel] = {};

        // room locked by the participants can't join
        if (peers[channel]['lock'] === true && peers[channel]['password'] != channel_password) {
            log.debug('[' + socket.id + '] [Warning] Room Is Locked', channel);
            return socket.emit('roomIsLocked');
        }

        // Store identity metadata privately on server-side socket for role recovery without broadcasting it
        socket.peer_uuid = peer_uuid;
        socket.authenticatedUsername = authenticatedUsername || null;
        socket.isScheduledHost = Boolean(isScheduledHost);

        const hasLiveHost = Object.entries(presenters[channel]).some(
            ([existingID, entry]) => entry && entry.is_host === true && sockets[existingID]?.connected
        );
        const hasLiveSameUuidPresenter = Object.entries(presenters[channel]).some(
            ([existingPeerID, existingPresenter]) =>
                existingPeerID !== socket.id &&
                sockets[existingPeerID]?.connected &&
                existingPresenter &&
                existingPresenter.is_presenter === true &&
                peer_uuid &&
                existingPresenter.peer_uuid === peer_uuid
        );

        let recoveredRole = null;
        // Recover presenter status only when no live socket already holds this peer_uuid.
        // A live presenter must never lose the role to another connection.
        if (!hasLiveSameUuidPresenter) {
            for (const [existingPeerID, existingPresenter] of Object.entries(presenters[channel])) {
                if (
                    existingPeerID !== socket.id &&
                    !sockets[existingPeerID]?.connected &&
                    existingPresenter &&
                    existingPresenter.is_presenter === true &&
                    peer_uuid &&
                    existingPresenter.peer_uuid === peer_uuid
                ) {
                    recoveredRole = {
                        is_host: existingPresenter.is_host !== false,
                        is_cohost: existingPresenter.is_cohost === true,
                    };
                    delete presenters[channel][existingPeerID];
                    log.debug('[' + socket.id + '] Presenter recovered on reconnect', {
                        previous_peer_id: existingPeerID,
                        peer_name: peer_name,
                    });
                    break;
                }
            }

            const roleHistory = getRoomRoleHistory(channel);
            if (!recoveredRole && peer_uuid && roleHistory.byUuid.has(peer_uuid)) {
                const savedRole = roleHistory.byUuid.get(peer_uuid);
                if (savedRole && savedRole.is_presenter) {
                    recoveredRole = {
                        is_host: savedRole.is_host === true,
                        is_cohost: savedRole.is_cohost === true,
                    };
                }
            }
            if (!recoveredRole && isScheduledHost && roleHistory.scheduledHostRole?.is_presenter) {
                recoveredRole = {
                    is_host: roleHistory.scheduledHostRole.is_host === true,
                    is_cohost: roleHistory.scheduledHostRole.is_cohost === true,
                };
            }
            if (!recoveredRole && authenticatedUsername && roleHistory.byUser.has(authenticatedUsername)) {
                const savedUserRole = roleHistory.byUser.get(authenticatedUsername);
                if (savedUserRole && savedUserRole.is_presenter) {
                    recoveredRole = {
                        is_host: savedUserRole.is_host === true,
                        is_cohost: savedUserRole.is_cohost === true,
                    };
                }
            }

            // Clean up any stale disconnected presenter entry for the same authenticated host/scheduler
            if (recoveredRole && (authenticatedUsername || isScheduledHost)) {
                for (const [existingPeerID, existingPresenter] of Object.entries(presenters[channel])) {
                    if (
                        existingPeerID !== socket.id &&
                        !sockets[existingPeerID]?.connected &&
                        existingPresenter &&
                        ((authenticatedUsername && existingPresenter.username === authenticatedUsername) ||
                            (isScheduledHost && existingPresenter.is_scheduled_host))
                    ) {
                        delete presenters[channel][existingPeerID];
                    }
                }
            }
        }

        // Match configured presenters against authenticated account names or verified tokens,
        // never client-selected display names.
        const isConfiguredPresenter =
            Boolean(authenticatedUsername && roomPresenters && roomPresenters.includes(authenticatedUsername)) ||
            Boolean(effectiveToken && is_presenter) ||
            Boolean(isScheduledHost);
        const isFirstPresenter =
            Object.keys(presenters[channel]).length === 0 && (!scheduledMeeting || isScheduledHost);

        let isHost = false;
        let isCohost = false;
        if (recoveredRole) {
            isHost = recoveredRole.is_host && !hasLiveHost;
            isCohost = !isHost && (recoveredRole.is_cohost || recoveredRole.is_host);
        } else if (isConfiguredPresenter || isFirstPresenter) {
            isHost = !hasLiveHost;
            isCohost = hasLiveHost;
        }

        const isPresenter = Boolean(isHost || isCohost);
        if (isPresenter) {
            presenters[channel][socket.id] = {
                peer_ip: peer_ip,
                peer_name: peer_name,
                peer_uuid: peer_uuid,
                username: authenticatedUsername || null,
                is_scheduled_host: Boolean(isScheduledHost),
                is_presenter: true,
                is_host: isHost,
                is_cohost: isCohost,
            };
            recordPeerRoleHistory(channel, {
                peerUuid: peer_uuid,
                username: authenticatedUsername,
                isScheduledHost,
                role: { is_host: isHost, is_cohost: isCohost, is_presenter: true },
            });
        }

        const peerRole = isHost ? 'host' : isCohost ? 'cohost' : 'participant';
        const isAdminHost = isHost && (!authenticatedUsername || authenticatedUsername === 'admin');
        const effectivePeerAvatar = peer_avatar || (isAdminHost ? '/images/yfm-host-avatar.png' : '');

        // Room locked by the host for new participants, only presenters can still join
        if (peers[channel]['joinLock'] === true && !isPresenter) {
            log.debug('[' + socket.id + '] [Warning] Room Is Locked for new participants', channel);
            delete presenters[channel][socket.id];
            return socket.emit('roomIsJoinLocked');
        }

        // Some peer info data
        const { osName, osVersion, browserName, browserVersion, extras } = peer_info;

        if (!roomMediaPermissions[channel]) {
            roomMediaPermissions[channel] = { allowAllMic: false, allowAllCam: false };
        }
        const roomPerms = roomMediaPermissions[channel];
        const micAllowed = isPresenter || Boolean(roomPerms.allowAllMic);
        const camAllowed = isPresenter || Boolean(roomPerms.allowAllCam);
        const initialVideoStatus = camAllowed ? peer_video_status : false;
        const initialAudioStatus = micAllowed ? peer_audio_status : false;

        // collect peers info grp by channels
        peers[channel][socket.id] = {
            peer_name: peer_name,
            peer_avatar: effectivePeerAvatar,
            peer_presenter: isPresenter,
            peer_role: peerRole,
            peer_mic_allowed: micAllowed,
            peer_cam_allowed: camAllowed,
            peer_video: peer_video,
            peer_audio: peer_audio,
            peer_video_status: initialVideoStatus,
            peer_audio_status: initialAudioStatus,
            peer_screen_status: peer_screen_status,
            peer_hand_status: peer_hand_status,
            peer_rec_status: peer_rec_status,
            peer_privacy_status: peer_privacy_status,
            os: osName ? `${osName} ${osVersion}` : '',
            browser: browserName ? `${browserName} ${browserVersion}` : '',
            extras: extras,
        };

        const activeRooms = getActiveRooms();

        log.debug('[Join] - active rooms and peers count', activeRooms);

        log.debug('[Join] - connected presenters grp by roomId', presenters);

        log.debug('[Join] - connected peers grp by roomId', peers);

        await addPeerTo(channel);

        channels[channel][socket.id] = socket;
        socket.channels[channel] = channel;

        const peerCounts = getPeerCount(channel);

        // Send some server info to joined peer
        await sendToPeer(socket.id, sockets, 'serverInfo', {
            peers_count: peerCounts,
            host_protected: hostCfg.protected,
            user_auth: hostCfg.user_auth,
            is_presenter: isPresenter,
            is_host: isHost,
            is_cohost: isCohost,
            peer_role: peerRole,
            peer_avatar: effectivePeerAvatar,
            mic_allowed: micAllowed,
            cam_allowed: camAllowed,
            room_media_permissions: roomPerms,
            join_locked: peers[channel]['joinLock'] === true,
            survey: {
                active: surveyEnabled,
                url: surveyURL,
            },
            redirect: {
                active: redirectEnabled,
                url: redirectURL,
            },
            maxRoomParticipants: hostCfg.maxRoomParticipants,
            // Whisper is exposed as a capability flag + segment length only.
            // The API key/basePath are server-side secrets and are never sent.
            whisper: {
                enabled: configWhisper.enabled,
                segmentSeconds: configWhisper.segmentSeconds,
            },
            //...
        });

        // SCENARIO: Notify when the first user join room and is awaiting assistance...
        if (peerCounts === 1) {
            nodemailer.sendEmailAlert('join', {
                room_id: channel,
                peer_name: peer_name,
                domain: socket.handshake.headers.host.split(':')[0],
                os: osName ? `${osName} ${osVersion}` : '',
                browser: browserName ? `${browserName} ${browserVersion}` : '',
            }); // .env EMAIL_ALERT=true
        }

        // Handle WebHook
        if (webhook.enabled) {
            // Trigger a POST request when a user joins
            config.timestamp = log.getDateTime(false);
            axios
                .post(webhook.url, { event: 'join', data: config }, { timeout: 5000 }) // 5 second timeout
                .then((response) => log.debug('Join event tracked:', response.data))
                .catch((error) => log.error('Error tracking join event:', error.message));
        }
    });

    /**
     * Relay ICE to peers
     */
    socket.on('relayICE', async (config) => {
        if (!Validate.isValidData(config)) return;
        const { peer_id, ice_candidate } = config;

        // log.debug('[' + socket.id + '] relay ICE-candidate to [' + peer_id + '] ', {
        //     address: config.ice_candidate,
        // });

        await sendToPeer(peer_id, sockets, 'iceCandidate', {
            peer_id: socket.id,
            ice_candidate: ice_candidate,
        });
    });

    /**
     * Relay SDP to peers
     */
    socket.on('relaySDP', async (config) => {
        if (!Validate.isValidData(config)) return;
        const { peer_id, session_description } = config;

        log.debug('[' + socket.id + '] relay SessionDescription to [' + peer_id + '] ', {
            type: session_description.type,
        });

        await sendToPeer(peer_id, sockets, 'sessionDescription', {
            peer_id: socket.id,
            session_description: session_description,
        });
    });

    /**
     * Handle Room action
     */
    socket.on('roomAction', async (cfg) => {
        // Prevent XSS injection
        const config = checkXSS(cfg);

        if (!Validate.isValidData(config)) {
            log.warn('Room action invalid data', { peer_id: socket.id, room_id: socket.room_id });
            return;
        }

        //log.debug('[' + socket.id + '] Room action:', config);
        const { room_id, peer_name, peer_uuid, password, action } = config;

        if (!peers[room_id]) {
            log.warn('Room action room not found', { peer_id: socket.id, room_id });
            return;
        }

        // Check if peer is presenter using the server-controlled socket.id
        // (NOT the client-supplied peer_id) to prevent role spoofing.
        const isPresenter = isPeerPresenter(room_id, socket.id, peer_name, peer_uuid);

        let room_is_locked = false;
        //
        try {
            switch (action) {
                case 'lock':
                    if (!isPresenter) return;
                    peers[room_id]['lock'] = true;
                    peers[room_id]['password'] = password;
                    await sendToRoom(room_id, socket.id, 'roomAction', {
                        peer_name: peer_name,
                        action: action,
                    });
                    room_is_locked = true;
                    break;
                case 'unlock':
                    if (!isPresenter) return;
                    delete peers[room_id]['lock'];
                    delete peers[room_id]['password'];
                    await sendToRoom(room_id, socket.id, 'roomAction', {
                        peer_name: peer_name,
                        action: action,
                    });
                    break;
                case 'joinLockOn':
                    if (!isPresenter) return;
                    peers[room_id]['joinLock'] = true;
                    await sendToRoom(room_id, socket.id, 'roomAction', {
                        peer_name: peer_name,
                        action: action,
                    });
                    break;
                case 'joinLockOff':
                    if (!isPresenter) return;
                    delete peers[room_id]['joinLock'];
                    await sendToRoom(room_id, socket.id, 'roomAction', {
                        peer_name: peer_name,
                        action: action,
                    });
                    break;
                case 'checkPassword':
                    const data = {
                        peer_name: peer_name,
                        action: action,
                        password: password == peers[room_id]['password'] ? 'OK' : 'KO',
                    };
                    await sendToPeer(socket.id, sockets, 'roomAction', data);
                    break;
                default:
                    break;
            }
        } catch (err) {
            log.error('Room action', toJson(err));
        }
        log.debug('[' + socket.id + '] Room ' + room_id, { locked: room_is_locked, password: password });
    });

    /**
     * Relay NAME to peers
     */
    socket.on('peerName', async (cfg) => {
        // Prevent XSS injection
        const config = checkXSS(cfg);

        if (!Validate.isValidData(config)) return;

        // log.debug('Peer name', config);
        const { room_id, peer_name_old, peer_name_new, peer_avatar } = config;

        let peer_id_to_update = null;

        for (let peer_id in peers[room_id]) {
            if (peer_id == socket.id) {
                peers[room_id][peer_id]['peer_name'] = peer_name_new;
                peers[room_id][peer_id]['peer_avatar'] = peer_avatar;
                // presenter
                if (presenters && presenters[room_id] && presenters[room_id][peer_id]) {
                    presenters[room_id][peer_id]['peer_name'] = peer_name_new;
                }
                peer_id_to_update = peer_id;
                log.debug('[' + socket.id + '] Peer profile changed', {
                    peer_name_old: peer_name_old,
                    peer_name_new: peer_name_new,
                });
                break;
            }
        }

        if (peer_id_to_update) {
            const data = {
                peer_id: peer_id_to_update,
                peer_name: peer_name_new,
                peer_avatar: peer_avatar,
            };
            log.debug('[' + socket.id + '] emit peerName to [room_id: ' + room_id + ']', data);

            await sendToRoom(room_id, socket.id, 'peerName', data);
        }
    });

    /**
     * Handle messages
     */
    socket.on('message', async (message) => {
        const data = checkXSS(message);

        log.debug('Got message', data);

        if (!Validate.isValidData(data)) return;

        // Security: only a joined peer of the room may broadcast into it.
        if (!isPeerInRoom(data.room_id, socket.id)) {
            log.debug('message blocked: sender is not a joined peer', {
                room_id: data.room_id,
                socket_id: socket.id,
            });
            return;
        }

        await sendToRoom(data.room_id, socket.id, 'message', data);
    });

    /**
     * Relay commands to peers or specific peer in the same room
     * @param {Object} cfg - The configuration object containing command details.
     * @param {string} cfg.action - The action to be performed (e.g., 'geoLocation').
     * @param {boolean} cfg.send_to_all - Whether to send the command to all peers in the room.
     * @param {Object} cfg.data - The data associated with the command.
     */
    socket.on('cmd', async (cfg) => {
        const config = checkXSS(cfg);

        if (!Validate.isValidData(config)) return;

        const { action, send_to_all, data } = config;

        const { room_id, peer_name, peer_uuid, to_peer_id } = data;

        log.debug('cmd', config);

        // Security: only a joined peer of the room may relay commands into it.
        if (!isPeerInRoom(room_id, socket.id)) {
            log.debug('cmd blocked: sender is not a joined peer', { room_id, socket_id: socket.id });
            return;
        }

        // Only the presenter can do this actions
        const presenterActions = ['geoLocation'];
        if (presenterActions.some((v) => action === v)) {
            // Authorize using the server-controlled socket.id, not the
            // client-supplied peer_id, to prevent role spoofing.
            const isPresenter = isPeerPresenter(room_id, socket.id, peer_name, peer_uuid);
            // if not presenter do nothing
            if (!isPresenter) return;
        }

        if (send_to_all) {
            log.debug('[' + socket.id + '] emit cmd to [room_id: ' + room_id + ']', config);

            await sendToRoom(room_id, socket.id, 'cmd', omitPeerUuid(config));
        } else {
            log.debug('[' + socket.id + '] emit cmd to [' + to_peer_id + '] from room_id [' + room_id + ']');

            await sendToPeer(to_peer_id, sockets, 'cmd', omitPeerUuid(config));
        }
    });

    /**
     * Relay Audio Video Hand ... Status to peers
     */
    socket.on('peerStatus', async (cfg) => {
        // Prevent XSS injection
        const config = checkXSS(cfg);

        if (!Validate.isValidData(config)) return;

        // log.debug('Peer status', config);
        const { room_id, peer_name, peer_id, element, status, extras } = config;

        // Security: only a joined peer of the room may broadcast status into it.
        if (!isPeerInRoom(room_id, socket.id)) {
            log.debug('peerStatus blocked: sender is not a joined peer', { room_id, socket_id: socket.id });
            return;
        }

        // Enforce Host / Co-Host permission before a participant can enable mic or camera
        const senderPeer = peers[room_id]?.[socket.id];
        const isSenderPresenter = isPeerPresenter(room_id, socket.id, peer_name, socket.peer_uuid);
        if (!isSenderPresenter && senderPeer) {
            if (element === 'audio' && status === true && !senderPeer.peer_mic_allowed) {
                senderPeer.peer_audio_status = false;
                await sendToPeer(socket.id, sockets, 'mediaPermissionDenied', { media_type: 'audio' });
                return;
            }
            if (element === 'video' && status === true && !senderPeer.peer_cam_allowed) {
                senderPeer.peer_video_status = false;
                await sendToPeer(socket.id, sockets, 'mediaPermissionDenied', { media_type: 'video' });
                return;
            }
        }

        const data = {
            peer_id: peer_id,
            peer_name: peer_name,
            element: element,
            status: status,
            extras: extras,
        };

        try {
            for (let peer_id in peers[room_id]) {
                if (peers[room_id][peer_id]['peer_name'] == peer_name && peer_id == socket.id) {
                    switch (element) {
                        case 'video':
                            peers[room_id][peer_id]['peer_video_status'] = status;
                            break;
                        case 'audio':
                            peers[room_id][peer_id]['peer_audio_status'] = status;
                            break;
                        case 'screen':
                            peers[room_id][peer_id]['peer_screen_status'] = status;
                            if (extras) peers[room_id][peer_id]['extras'] = extras;
                            if (!status) {
                                for (const [key, annotation] of videoTextAnnotations[room_id]?.entries() || []) {
                                    if (annotation.screenOwnerId === socket.id)
                                        videoTextAnnotations[room_id].delete(key);
                                }
                                for (const [key, annotation] of videoDrawingAnnotations[room_id]?.entries() || []) {
                                    if (annotation.screenOwnerId === socket.id) {
                                        videoDrawingAnnotations[room_id].delete(key);
                                    }
                                }
                            }
                            break;
                        case 'hand':
                            peers[room_id][peer_id]['peer_hand_status'] = status;
                            break;
                        case 'rec':
                            peers[room_id][peer_id]['peer_rec_status'] = status;
                            break;
                        case 'privacy':
                            peers[room_id][peer_id]['peer_privacy_status'] = status;
                            break;
                        default:
                            break;
                    }
                }
            }

            log.debug('[' + socket.id + '] emit peerStatus to [room_id: ' + room_id + ']', data);

            await sendToRoom(room_id, socket.id, 'peerStatus', data);
        } catch (err) {
            log.error('Peer Status', toJson(err));
        }
    });

    /**
     * Relay actions to peers or specific peer in the same room
     */
    socket.on('peerAction', async (cfg) => {
        // Prevent XSS injection
        const config = checkXSS(cfg);

        if (!Validate.isValidData(config)) return;

        // log.debug('Peer action', config);
        const {
            room_id,
            peer_id,
            peer_uuid,
            peer_name,
            peer_avatar,
            peer_use_video,
            peer_action,
            extras,
            send_to_all,
        } = config;

        // Security: only a joined peer of the room may relay actions into it.
        if (!isPeerInRoom(room_id, socket.id)) {
            log.debug('peerAction blocked: sender is not a joined peer', { room_id, socket_id: socket.id });
            return;
        }

        // Only the presenter (Host or Co-Host) can do these actions
        const presenterActions = ['muteAudio', 'hideVideo', 'ejectAll', 'stopScreen', 'recStart', 'recStop'];
        if (presenterActions.some((v) => peer_action === v)) {
            // Authorize using the server-controlled socket.id, not the
            // client-supplied peer_id, to prevent role spoofing.
            const isPresenter = isPeerPresenter(room_id, socket.id, peer_name, peer_uuid);
            if (!isPresenter) return;

            const isCallerHost = isPeerHost(room_id, socket.id, peer_name, peer_uuid);
            if (peer_action === 'ejectAll' && !isCallerHost) {
                return;
            }
            if (!send_to_all && !isCallerHost && peers[room_id]?.[peer_id]?.peer_role === 'host') {
                return;
            }
        }

        const data = {
            peer_id: peer_id,
            peer_name: peer_name,
            peer_avatar: peer_avatar,
            peer_action: peer_action,
            peer_use_video: peer_use_video,
            extras: extras,
        };

        if (send_to_all) {
            log.debug('[' + socket.id + '] emit peerAction to [room_id: ' + room_id + ']', data);

            await sendToRoom(room_id, socket.id, 'peerAction', data);
        } else {
            log.debug('[' + socket.id + '] emit peerAction to [' + peer_id + '] from room_id [' + room_id + ']');

            await sendToPeer(peer_id, sockets, 'peerAction', data);
        }
    });

    /**
     * Start caption
     */
    socket.on('caption', async (cfg) => {
        // Prevent XSS injection
        const config = checkXSS(cfg);

        if (!Validate.isValidData(config)) return;

        const { room_id } = config;

        // Security: only a joined peer of the room may broadcast captions into it.
        if (!isPeerInRoom(room_id, socket.id)) {
            log.debug('caption blocked: sender is not a joined peer', { room_id, socket_id: socket.id });
            return;
        }

        await sendToRoom(room_id, socket.id, 'caption', config);
    });

    /**
     * Whisper speech-to-text (OpenAI API or any OpenAI-compatible self-hosted server).
     *
     * This is an ASYNC SIDE-CHANNEL and is completely independent from the WebRTC
     * media path: the browser records a short segment from a SECONDARY copy of the
     * local microphone, sends it here for transcription, and distributes the
     * resulting text to peers over the WebRTC DataChannel. Peer audio/video is never
     * routed through Whisper, so call latency does not depend on Whisper latency.
     *
     * The Whisper API key lives only in server config and is NEVER sent to the browser.
     * https://platform.openai.com/docs/api-reference/audio/createTranscription
     */
    socket.on('getWhisperTranscription', async ({ room_id, audio, mimeType, language } = {}, cb) => {
        if (typeof cb !== 'function') return;

        // Security: only a joined peer of the room may use the transcription proxy.
        if (!isPeerInRoom(room_id, socket.id)) {
            return cb({ error: 'Room not found' });
        }

        if (!configWhisper.enabled) {
            return cb({ error: 'Whisper transcription is disabled. Please try again later!' });
        }

        try {
            // 1. Validate + decode the base64 audio payload and enforce the
            //    configured max size (defense against oversized uploads).
            const buffer = whisperLib.decodeAudioPayload(audio, configWhisper.maxAudioBytes);

            // 2. Restrict to a small allow-list of audio MIME types and map to a file extension.
            const type = typeof mimeType === 'string' && mimeType.startsWith('audio/') ? mimeType : 'audio/webm';
            const ext = whisperLib.resolveAudioExtension(type);

            // 3. Build the multipart/form-data request expected by the OpenAI-compatible /audio/transcriptions endpoint
            const FormData = require('form-data');
            const form = new FormData();
            form.append('file', buffer, { filename: `segment.${ext}`, contentType: type });
            form.append('model', configWhisper.model || 'whisper-1');
            form.append('response_format', 'verbose_json');

            // Per-request language hint wins over the server default; empty = auto-detect.
            const lang = typeof language === 'string' && language ? language : configWhisper.language;
            if (lang) form.append('language', lang);

            const headers = { ...form.getHeaders() };
            // Only attach auth when configured (self-hosted servers may not require it).
            if (configWhisper.apiKey) headers['Authorization'] = `Bearer ${configWhisper.apiKey}`;

            // basePath comes from trusted server config only; we just append the fixed path.
            const base = (configWhisper.basePath || 'https://api.openai.com/v1/').replace(/\/?$/, '/');
            const url = `${base}audio/transcriptions`;

            const response = await axios.post(url, form, {
                headers,
                timeout: 30000,
                maxBodyLength: Infinity,
                maxContentLength: Infinity,
            });

            // Support both the OpenAI shape ({ text }) and plain-string/verbose responses.
            const raw = response.data && typeof response.data === 'object' ? response.data.text : response.data;
            const detectedLanguage =
                (response.data && typeof response.data === 'object' && response.data.language) || lang || '';

            // 4. Filter Whisper hallucinations + low-confidence/no-speech output on
            //    silent/near-silent audio.
            const segments = Array.isArray(response.data?.segments) ? response.data.segments : [];
            const text = whisperLib.filterTranscript(typeof raw === 'string' ? raw : '', segments);

            // Do NOT log raw audio, API keys, or full transcripts. Metadata only.
            log.debug('Whisper transcription', {
                room_id,
                language: detectedLanguage || 'auto',
                bytes: buffer.length,
                chars: text.length,
            });

            cb({ text, language: detectedLanguage });
        } catch (error) {
            // Never leak API credentials or upstream URLs to the client.
            const safeMessage = error?.response?.status
                ? `Whisper request failed (HTTP ${error.response.status})`
                : error?.code === 'ECONNABORTED'
                  ? 'Whisper request timed out'
                  : error?.message || 'Whisper transcription failed';
            log.error('Whisper transcription error', {
                room_id,
                status: error?.response?.status,
                message: error?.message,
            });
            cb({ error: safeMessage });
        }
    });

    /**
     * Relay Kick out peer from room
     */
    socket.on('kickOut', async (cfg) => {
        // Prevent XSS injection
        const config = checkXSS(cfg);

        if (!Validate.isValidData(config)) return;

        // peer_id here is the TARGET to kick; the caller's identity is the
        // server-controlled socket.id, not anything the client supplies.
        const { room_id, peer_id, peer_uuid, peer_name, peer_kicked_reason } = config;

        // Authorize the caller using socket.id to prevent role spoofing.
        const isPresenter = isPeerPresenter(room_id, socket.id, peer_name, peer_uuid);
        const isCallerHost = isPeerHost(room_id, socket.id, peer_name, peer_uuid);
        const targetRole = peers[room_id]?.[peer_id]?.peer_role;

        // Co-Hosts cannot kick out the Host or another Co-Host.
        if (!isCallerHost && (targetRole === 'host' || targetRole === 'cohost')) {
            return;
        }

        // Only the presenter (Host or Co-Host) can kickOut others
        if (isPresenter) {
            log.debug('[' + socket.id + '] kick out peer [' + peer_id + '] from room_id [' + room_id + ']');

            await sendToPeer(peer_id, sockets, 'kickOut', {
                peer_name: peer_name,
                peer_kicked_reason: peer_kicked_reason,
            });
        }
    });

    /**
     * Host-only role management: promote/demote Co-Host or transfer Host
     */
    socket.on('roleAction', async (cfg) => {
        const config = checkXSS(cfg);
        if (!Validate.isValidData(config)) return;

        const { room_id, target_peer_id, peer_uuid, peer_name, action } = config;
        if (!room_id || !target_peer_id || !action) return;
        if (!peers[room_id] || !presenters[room_id]) return;
        if (roomMetaKeys.has(target_peer_id) || target_peer_id === socket.id) return;

        // Only the current Primary Host can manage Host/Co-Host roles
        if (!isPeerHost(room_id, socket.id, peer_name, peer_uuid)) {
            log.debug('roleAction blocked: caller is not room host', {
                room_id,
                caller: socket.id,
                action,
            });
            return;
        }

        const targetPeer = peers[room_id][target_peer_id];
        const targetSocket = sockets[target_peer_id];
        if (!targetPeer || !targetSocket) return;

        if (action === 'makeCohost') {
            presenters[room_id][target_peer_id] = {
                peer_ip: getSocketIP(targetSocket) || '',
                peer_name: targetPeer.peer_name,
                peer_uuid: targetSocket.peer_uuid || '',
                username: targetSocket.authenticatedUsername || null,
                is_scheduled_host: Boolean(targetSocket.isScheduledHost),
                is_presenter: true,
                is_host: false,
                is_cohost: true,
            };
            targetPeer.peer_presenter = true;
            targetPeer.peer_role = 'cohost';
            targetPeer.peer_mic_allowed = true;
            targetPeer.peer_cam_allowed = true;
            recordPeerRoleHistory(room_id, {
                peerUuid: targetSocket.peer_uuid,
                username: targetSocket.authenticatedUsername,
                isScheduledHost: targetSocket.isScheduledHost,
                role: { is_host: false, is_cohost: true, is_presenter: true },
                forceUserUpdate: true,
            });
        } else if (action === 'removeCohost') {
            if (presenters[room_id][target_peer_id]?.is_host) return;
            delete presenters[room_id][target_peer_id];
            targetPeer.peer_presenter = false;
            targetPeer.peer_role = 'participant';
            const roomPerms = roomMediaPermissions[room_id] || { allowAllMic: false, allowAllCam: false };
            targetPeer.peer_mic_allowed = Boolean(roomPerms.allowAllMic);
            targetPeer.peer_cam_allowed = Boolean(roomPerms.allowAllCam);
            recordPeerRoleHistory(room_id, {
                peerUuid: targetSocket.peer_uuid,
                username: targetSocket.authenticatedUsername,
                isScheduledHost: targetSocket.isScheduledHost,
                role: null,
                forceUserUpdate: true,
            });
        } else if (action === 'transferHost') {
            presenters[room_id][target_peer_id] = {
                peer_ip: getSocketIP(targetSocket) || '',
                peer_name: targetPeer.peer_name,
                peer_uuid: targetSocket.peer_uuid || '',
                username: targetSocket.authenticatedUsername || null,
                is_scheduled_host: Boolean(targetSocket.isScheduledHost),
                is_presenter: true,
                is_host: true,
                is_cohost: false,
            };
            targetPeer.peer_presenter = true;
            targetPeer.peer_role = 'host';
            targetPeer.peer_mic_allowed = true;
            targetPeer.peer_cam_allowed = true;
            recordPeerRoleHistory(room_id, {
                peerUuid: targetSocket.peer_uuid,
                username: targetSocket.authenticatedUsername,
                isScheduledHost: targetSocket.isScheduledHost,
                role: { is_host: true, is_cohost: false, is_presenter: true },
                forceUserUpdate: true,
            });

            // Demote previous host to Co-Host so they keep moderation controls
            if (presenters[room_id][socket.id]) {
                presenters[room_id][socket.id].is_host = false;
                presenters[room_id][socket.id].is_cohost = true;
                presenters[room_id][socket.id].is_presenter = true;
            }
            if (peers[room_id][socket.id]) {
                peers[room_id][socket.id].peer_presenter = true;
                peers[room_id][socket.id].peer_role = 'cohost';
                peers[room_id][socket.id].peer_mic_allowed = true;
                peers[room_id][socket.id].peer_cam_allowed = true;
            }
            recordPeerRoleHistory(room_id, {
                peerUuid: socket.peer_uuid,
                username: socket.authenticatedUsername,
                isScheduledHost: socket.isScheduledHost,
                role: { is_host: false, is_cohost: true, is_presenter: true },
                forceUserUpdate: true,
            });
        } else {
            return;
        }

        const roles = {};
        for (const pid of Object.keys(peers[room_id])) {
            if (roomMetaKeys.has(pid) || !peers[room_id][pid]) continue;
            roles[pid] = {
                peer_presenter: Boolean(peers[room_id][pid].peer_presenter),
                peer_role: peers[room_id][pid].peer_role || 'participant',
                peer_mic_allowed: Boolean(peers[room_id][pid].peer_mic_allowed),
                peer_cam_allowed: Boolean(peers[room_id][pid].peer_cam_allowed),
            };
        }

        const payload = {
            action,
            target_peer_id,
            target_peer_name: targetPeer.peer_name,
            actor_peer_id: socket.id,
            actor_peer_name: peer_name,
            roles,
        };

        log.debug('roleAction updated', { room_id, action, target_peer_id, actor: socket.id });
        await sendToRoom(room_id, socket.id, 'roleUpdated', payload);
        await sendToPeer(socket.id, sockets, 'roleUpdated', payload);

        // If demoted from Co-Host and room defaults keep mic/cam locked, enforce media off
        if (action === 'removeCohost') {
            if (!targetPeer.peer_mic_allowed && targetPeer.peer_audio_status) {
                targetPeer.peer_audio_status = false;
                await sendToPeer(target_peer_id, sockets, 'peerAction', {
                    peer_id: target_peer_id,
                    peer_name: peer_name,
                    peer_action: 'muteAudio',
                });
            }
            if (!targetPeer.peer_cam_allowed && targetPeer.peer_video_status) {
                targetPeer.peer_video_status = false;
                await sendToPeer(target_peer_id, sockets, 'peerAction', {
                    peer_id: target_peer_id,
                    peer_name: peer_name,
                    peer_action: 'hideVideo',
                });
            }
        }
    });

    /**
     * Host / Co-Host media permission management (grant / revoke / deny / grantAll / revokeAll)
     */
    socket.on('mediaPermission', async (cfg) => {
        const config = checkXSS(cfg);
        if (!Validate.isValidData(config)) return;

        const { room_id, target_peer_id, peer_uuid, peer_name, action, media_type } = config;
        if (!room_id || !action || !media_type) return;
        if (!peers[room_id]) return;
        if (!['audio', 'video', 'both'].includes(media_type)) return;

        const isCallerPresenter = isPeerPresenter(room_id, socket.id, peer_name, peer_uuid);
        if (!isCallerPresenter) {
            log.debug('mediaPermission blocked: caller is not Host or Co-Host', {
                room_id,
                caller: socket.id,
                action,
            });
            return;
        }
        const isCallerHost = isPeerHost(room_id, socket.id, peer_name, peer_uuid);

        if (!roomMediaPermissions[room_id]) {
            roomMediaPermissions[room_id] = { allowAllMic: false, allowAllCam: false };
        }
        const roomPerms = roomMediaPermissions[room_id];

        const applyAudio = media_type === 'audio' || media_type === 'both';
        const applyVideo = media_type === 'video' || media_type === 'both';

        let targetPeerName = '';

        if (action === 'grant' || action === 'revoke') {
            if (!target_peer_id || roomMetaKeys.has(target_peer_id) || !peers[room_id][target_peer_id]) return;
            const targetPeer = peers[room_id][target_peer_id];
            targetPeerName = targetPeer.peer_name;
            const targetRole = targetPeer.peer_role || 'participant';

            if (action === 'revoke' && !isCallerHost && (targetRole === 'host' || targetRole === 'cohost')) {
                return;
            }

            const allowed = action === 'grant';
            if (applyAudio) targetPeer.peer_mic_allowed = allowed;
            if (applyVideo) targetPeer.peer_cam_allowed = allowed;

            if (!allowed) {
                if (applyAudio) {
                    targetPeer.peer_audio_status = false;
                    await sendToPeer(target_peer_id, sockets, 'peerAction', {
                        peer_id: target_peer_id,
                        peer_name: peer_name,
                        peer_action: 'muteAudio',
                    });
                }
                if (applyVideo) {
                    targetPeer.peer_video_status = false;
                    await sendToPeer(target_peer_id, sockets, 'peerAction', {
                        peer_id: target_peer_id,
                        peer_name: peer_name,
                        peer_action: 'hideVideo',
                    });
                }
            }
        } else if (action === 'deny') {
            if (!target_peer_id || roomMetaKeys.has(target_peer_id) || !peers[room_id][target_peer_id]) return;
            targetPeerName = peers[room_id][target_peer_id].peer_name;
            await sendToPeer(target_peer_id, sockets, 'mediaPermissionUpdated', {
                action: 'deny',
                media_type,
                target_peer_id,
                target_peer_name: targetPeerName,
                actor_peer_id: socket.id,
                actor_peer_name: peer_name,
                roomPermissions: roomPerms,
            });
            return;
        } else if (action === 'grantAll' || action === 'revokeAll') {
            const allowed = action === 'grantAll';
            if (applyAudio) roomPerms.allowAllMic = allowed;
            if (applyVideo) roomPerms.allowAllCam = allowed;

            for (const pid of Object.keys(peers[room_id])) {
                if (roomMetaKeys.has(pid) || !peers[room_id][pid]) continue;
                const p = peers[room_id][pid];
                const pRole = p.peer_role || 'participant';
                if (pRole === 'host' || pRole === 'cohost') continue;
                if (applyAudio) p.peer_mic_allowed = allowed;
                if (applyVideo) p.peer_cam_allowed = allowed;
                if (!allowed) {
                    if (applyAudio) {
                        p.peer_audio_status = false;
                        await sendToPeer(pid, sockets, 'peerAction', {
                            peer_id: pid,
                            peer_name: peer_name,
                            peer_action: 'muteAudio',
                        });
                    }
                    if (applyVideo) {
                        p.peer_video_status = false;
                        await sendToPeer(pid, sockets, 'peerAction', {
                            peer_id: pid,
                            peer_name: peer_name,
                            peer_action: 'hideVideo',
                        });
                    }
                }
            }
        } else {
            return;
        }

        const permissions = {};
        for (const pid of Object.keys(peers[room_id])) {
            if (roomMetaKeys.has(pid) || !peers[room_id][pid]) continue;
            permissions[pid] = {
                peer_mic_allowed: Boolean(peers[room_id][pid].peer_mic_allowed),
                peer_cam_allowed: Boolean(peers[room_id][pid].peer_cam_allowed),
            };
        }

        const payload = {
            action,
            media_type,
            target_peer_id: target_peer_id || null,
            target_peer_name: targetPeerName,
            actor_peer_id: socket.id,
            actor_peer_name: peer_name,
            permissions,
            roomPermissions: { ...roomPerms },
        };

        log.debug('mediaPermission updated', { room_id, action, media_type, target_peer_id });
        await sendToRoom(room_id, socket.id, 'mediaPermissionUpdated', payload);
        await sendToPeer(socket.id, sockets, 'mediaPermissionUpdated', payload);
    });

    /**
     * Participant requests permission from Host / Co-Host to enable mic or camera
     */
    socket.on('mediaPermissionRequest', async (cfg) => {
        const config = checkXSS(cfg);
        if (!Validate.isValidData(config)) return;

        const { room_id, peer_name, media_type } = config;
        if (!room_id || !isPeerInRoom(room_id, socket.id)) return;
        if (!['audio', 'video', 'both'].includes(media_type)) return;

        const now = Date.now();
        if (!socket._lastPermReq) socket._lastPermReq = {};
        if (now - (socket._lastPermReq[media_type] || 0) < 4000) {
            return;
        }
        socket._lastPermReq[media_type] = now;

        const requesterName = peers[room_id]?.[socket.id]?.peer_name || peer_name || 'Participant';
        const roomPresentersMap = presenters[room_id] || {};
        for (const [presenterSocketId, entry] of Object.entries(roomPresentersMap)) {
            if (!entry || !entry.is_presenter || !sockets[presenterSocketId]?.connected) continue;
            await sendToPeer(presenterSocketId, sockets, 'mediaPermissionRequested', {
                requester_peer_id: socket.id,
                requester_peer_name: requesterName,
                media_type,
            });
        }
    });

    /**
     * Relay File info
     */
    socket.on('fileInfo', async (cfg) => {
        // Prevent XSS injection
        const config = checkXSS(cfg);

        if (!Validate.isValidData(config)) return;

        // log.debug('File info', config);
        const { room_id, peer_id, peer_name, peer_avatar, broadcast, file } = config;

        // Security: only a joined peer of the room may share file info into it.
        if (!isPeerInRoom(room_id, socket.id)) {
            log.debug('fileInfo blocked: sender is not a joined peer', { room_id, socket_id: socket.id });
            return;
        }

        // check if valid fileName
        if (!isValidFileName(file.fileName)) {
            log.debug('[' + socket.id + '] File name not valid', config);
            return;
        }

        function bytesToSize(bytes) {
            let sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
            if (bytes == 0) return '0 Byte';
            let i = parseInt(Math.floor(Math.log(bytes) / Math.log(1024)));
            return Math.round(bytes / Math.pow(1024, i), 2) + ' ' + sizes[i];
        }

        log.debug('[' + socket.id + '] Peer [' + peer_name + '] send file to room_id [' + room_id + ']', {
            peerName: peer_name,
            peerAvatar: peer_avatar,
            fileName: file.fileName,
            fileSize: bytesToSize(file.fileSize),
            fileType: file.fileType,
            broadcast: broadcast,
        });

        if (broadcast) {
            await sendToRoom(room_id, socket.id, 'fileInfo', config);
        } else {
            await sendToPeer(peer_id, sockets, 'fileInfo', config);
        }
    });

    /**
     * Abort file sharing
     */
    socket.on('fileAbort', async (cfg) => {
        // Prevent XSS injection
        const config = checkXSS(cfg);

        if (!Validate.isValidData(config)) return;

        const { room_id, peer_name } = config;

        // Security: only a joined peer of the room may broadcast into it.
        if (!isPeerInRoom(room_id, socket.id)) {
            log.debug('fileAbort blocked: sender is not a joined peer', { room_id, socket_id: socket.id });
            return;
        }

        log.debug('[' + socket.id + '] Peer [' + peer_name + '] send fileAbort to room_id [' + room_id + ']');
        await sendToRoom(room_id, socket.id, 'fileAbort');
    });

    socket.on('fileReceiveAbort', async (cfg) => {
        const config = checkXSS(cfg);

        if (!Validate.isValidData(config)) return;

        const { room_id, peer_name } = config;

        // Security: only a joined peer of the room may broadcast into it.
        if (!isPeerInRoom(room_id, socket.id)) {
            log.debug('fileReceiveAbort blocked: sender is not a joined peer', { room_id, socket_id: socket.id });
            return;
        }

        log.debug('[' + socket.id + '] Peer [' + peer_name + '] send fileReceiveAbort to room_id [' + room_id + ']');
        await sendToRoom(room_id, socket.id, 'fileReceiveAbort', config);
    });

    /**
     * Relay video player action
     */
    socket.on('videoPlayer', async (cfg) => {
        // Prevent XSS injection
        const config = checkXSS(cfg);

        if (!Validate.isValidData(config)) return;

        // log.debug('Video player', config);
        const { room_id, peer_id, peer_name, video_action, video_src, broadcast } = config;

        // Security: only a joined peer of the room may drive the shared video player.
        if (!isPeerInRoom(room_id, socket.id)) {
            log.debug('videoPlayer blocked: sender is not a joined peer', { room_id, socket_id: socket.id });
            return;
        }

        // Check if valid video src url
        if (video_action == 'open' && !isValidHttpURL(video_src)) {
            log.debug('[' + socket.id + '] Video src not valid', config);
            return;
        }

        const data = {
            peer_id: socket.id,
            peer_name: peer_name,
            video_action: video_action,
            video_src: video_src,
            broadcast: broadcast,
        };

        if (peer_id) {
            log.debug('[' + socket.id + '] emit videoPlayer to [' + peer_id + '] from room_id [' + room_id + ']', data);

            await sendToPeer(peer_id, sockets, 'videoPlayer', data);
        } else {
            log.debug('[' + socket.id + '] emit videoPlayer to [room_id: ' + room_id + ']', data);

            await sendToRoom(room_id, socket.id, 'videoPlayer', data);
        }
    });

    /**
     * Whiteboard actions for all user in the same room
     */
    socket.on('wbCanvasToJson', async (cfg) => {
        // Prevent XSS injection
        const config = checkXSS(cfg);

        if (!Validate.isValidData(config)) return;

        // Security: cap payload size. A joined peer could otherwise spam
        // huge canvas JSONs to chew CPU on every other peer's renderer.
        // 2 MB is far above any realistic whiteboard state (a few hundred
        // strokes + several base64-encoded images), well below DoS range.
        if (typeof config.wbCanvasJson === 'string' && config.wbCanvasJson.length > 2_000_000) {
            log.debug('wbCanvasToJson blocked: payload too large', {
                size: config.wbCanvasJson.length,
            });
            return;
        }

        // log.debug('Whiteboard send canvas', config);
        const { room_id, peer_name, peer_uuid } = config;

        // Security: require the sender to be an actual joined peer of the room.
        // Without this, a socket that never joined could broadcast whiteboard
        // payloads to all real peers in the room.
        if (!peers[room_id] || !peers[room_id][socket.id]) {
            log.debug('wbCanvasToJson blocked: sender is not a joined peer', {
                room_id,
                socket_id: socket.id,
            });
            return;
        }

        // Security: when the whiteboard is locked, only the presenter may
        // overwrite the shared canvas. The lock state is server-authoritative
        // and does not depend on the client toggling its local wbIsLock flag.
        if (wbLocks[room_id] && !isPeerPresenter(room_id, socket.id, peer_name, peer_uuid)) {
            log.debug('wbCanvasToJson blocked: whiteboard is locked and sender is not presenter', {
                peer_name,
            });
            return;
        }

        // Security: strip fabric image objects whose `src` would force
        // recipients' browsers to make outbound requests to attacker-chosen
        // URLs (used as tracking beacons / internal-network probes). Only
        // https://, http:// to public hosts, and data:image/ are allowed.
        Validate.sanitizeWbCanvasJson(config, (msg, ctx) => log.debug(msg, ctx));

        await sendToRoom(room_id, socket.id, 'wbCanvasToJson', omitPeerUuid(config));
    });

    /**
     * Handle whiteboard object updates (upsert/remove) from clients.
     * Validates the data, checks permissions, and broadcasts to the room.
     * @param {Object} cfg - The configuration object containing whiteboard object update data.
     * @param {string} cfg.room_id - The ID of the room.
     * @param {string} cfg.peer_name - The name of the peer sending the update.
     * @param {string} cfg.peer_uuid - The UUID of the peer sending the update.
     * @param {string} cfg.action - The action to perform ('upsert' or 'remove').
     * @param {string} cfg.object_id - The ID of the whiteboard object.
     * @param {Object} [cfg.object] - The whiteboard object data (required for 'upsert' action).
     */
    socket.on('whiteboardObject', async (cfg) => {
        const config = checkXSS(cfg);

        if (!Validate.isValidData(config)) return;

        let rawSize;
        try {
            rawSize = JSON.stringify(config).length;
        } catch (_) {
            return;
        }
        if (rawSize > 2_000_000) return;

        const { room_id, peer_name, peer_uuid, action, object_id } = config;
        if (!peers[room_id] || !peers[room_id][socket.id]) return;
        if (wbLocks[room_id] && !isPeerPresenter(room_id, socket.id, peer_name, peer_uuid)) return;
        if (!['upsert', 'remove'].includes(action)) return;
        if (typeof object_id !== 'string' || object_id.length > 200) return;

        if (action === 'upsert') {
            if (!config.object || typeof config.object !== 'object') return;
            const canvas = { wbCanvasJson: { objects: [config.object] } };
            Validate.sanitizeWbCanvasJson(canvas, (msg, ctx) => log.debug(msg, ctx));
            if (canvas.wbCanvasJson.objects.length !== 1) return;
            config.object = canvas.wbCanvasJson.objects[0];
            config.object.wbId = object_id;
            config.object.wbAuthor = String(peers[room_id][socket.id].peer_name || 'Participant').slice(0, 40);
            config.object.wbAuthorId = socket.id;
        } else {
            delete config.object;
        }

        await sendToRoom(room_id, socket.id, 'whiteboardObject', omitPeerUuid(config));
    });

    /**
     * Handle whiteboard pointer updates from clients.
     * Validates the data, checks permissions, and broadcasts to the room.
     * @param {Object} cfg - The configuration object containing pointer data.
     * @param {string} cfg.room_id - The ID of the room.
     * @param {number} cfg.x - The x-coordinate of the pointer.
     * @param {number} cfg.y - The y-coordinate of the pointer.
     * @param {boolean} cfg.active - Whether the pointer is active.
     */
    socket.on('whiteboardPointer', async (cfg) => {
        if (!cfg || typeof cfg !== 'object') return;

        const room_id = cfg.room_id;
        if (!wbParticipantNames[room_id] || !peers[room_id] || !peers[room_id][socket.id]) return;

        const now = Date.now();
        if (cfg.active && now - (socket.lastWhiteboardPointerAt || 0) < 25) return;
        socket.lastWhiteboardPointerAt = now;

        const x = Number(cfg.x);
        const y = Number(cfg.y);
        if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 100_000 || Math.abs(y) > 100_000) return;
        const peer = peers[room_id][socket.id];
        if (wbLocks[room_id] && !isPeerPresenter(room_id, socket.id, peer.peer_name, peer.peer_uuid)) return;

        await sendToRoom(room_id, socket.id, 'whiteboardPointer', {
            peer_id: socket.id,
            peer_name: String(peers[room_id][socket.id].peer_name || 'Participant').slice(0, 40),
            x,
            y,
            active: Boolean(cfg.active),
        });
    });

    /**
     * Handle whiteboard actions from clients.
     * Validates the data, checks permissions, and broadcasts to the room.
     * @param {Object} cfg - The configuration object containing action data.
     * @param {string} cfg.room_id - The ID of the room.
     * @param {string} cfg.peer_name - The name of the peer.
     * @param {string} cfg.peer_uuid - The UUID of the peer.
     * @param {string} cfg.action - The action to perform (e.g., lock, unlock).
     */
    socket.on('whiteboardAction', async (cfg) => {
        // Prevent XSS injection
        const config = checkXSS(cfg);

        if (!Validate.isValidData(config)) return;

        const { room_id, peer_name, peer_uuid, action } = config;

        // Security: require the sender to be an actual joined peer of the room
        // (see wbCanvasToJson above for rationale).
        if (!peers[room_id] || !peers[room_id][socket.id]) {
            log.debug('whiteboardAction blocked: sender is not a joined peer', {
                room_id,
                socket_id: socket.id,
            });
            return;
        }

        // Security: whiteboardAction mutates global whiteboard state
        // (clear / undo / redo / bgcolor / lock / unlock / open / close) for
        // every other peer. Only the presenter is allowed to trigger these.
        // Verify against server-known peer identity, not client-supplied
        // peer_name / peer_uuid (which are attacker-controlled in the request
        // body).
        if (!isPeerPresenter(room_id, socket.id, peer_name, peer_uuid)) {
            log.debug('whiteboardAction blocked: sender is not presenter', {
                action,
                peer_name,
            });
            return;
        }

        // Overwrite the broadcast peer_name with the server-known value so a
        // presenter can't be tricked into proxying an HTML payload supplied
        // in the request body (the client renders peer_name inside a
        // SweetAlert toast).
        const stored = peers[room_id][socket.id];
        if (stored && stored.peer_name) {
            config.peer_name = stored.peer_name;
        }

        // Track lock state server-side so late-joining peers / future
        // requests are gated even if the presenter never re-toggles the
        // button.
        if (action === 'lock') wbLocks[room_id] = true;
        if (action === 'unlock') delete wbLocks[room_id];
        if (action === 'participantNames') {
            config.status = Boolean(config.status);
            wbParticipantNames[room_id] = config.status;
        }

        log.debug('Whiteboard', config);
        await sendToRoom(room_id, socket.id, 'whiteboardAction', omitPeerUuid(config));
    });

    /**
     * Handle video drawing updates from clients.
     * Validates the data, checks permissions, and broadcasts to the room.
     * @param {Object} cfg - The configuration object containing video drawing data.
     * @param {string} cfg.room_id - The ID of the room.
     * @param {string} cfg.screenOwnerId - The ID of the screen owner.
     * @param {'pen'|'text'|'annotation'} cfg.type - The annotation type.
     * @param {'create'|'move'|'delete'|'clear'} [cfg.action] - The annotation action.
     * @param {string} [cfg.annotationId] - The text annotation identifier.
     * @param {Array} [cfg.points] - The array of points representing a pen stroke.
     * @param {string} [cfg.text] - The text annotation content.
     * @param {boolean} cfg.end - Whether this is the end of the drawing.
     */
    socket.on('videoDrawing', async (cfg) => {
        const config = checkXSS(cfg);
        if (!Validate.isValidData(config)) return;

        const { room_id, screenOwnerId, type, action, annotationId, points, text, x, y, end, tool, color, width } =
            config;
        if (!isPeerInRoom(room_id, socket.id) || !peers[room_id]?.[screenOwnerId]) return;

        if (type === 'annotation') {
            const roomAnnotations = (videoDrawingAnnotations[room_id] ||= new Map());
            if (action === 'clear') {
                const clearAll = socket.id === screenOwnerId;
                for (const [key, annotation] of roomAnnotations) {
                    if (annotation.screenOwnerId === screenOwnerId && (clearAll || annotation.drawerId === socket.id)) {
                        roomAnnotations.delete(key);
                    }
                }
                await sendToRoom(room_id, socket.id, 'videoDrawing', {
                    type,
                    action,
                    screenOwnerId,
                    drawerId: socket.id,
                    clearAll,
                });
                return;
            }

            const validId = typeof annotationId === 'string' && annotationId.length > 0 && annotationId.length <= 100;
            const validPoints =
                Array.isArray(points) &&
                points.length >= 2 &&
                points.length <= 2048 &&
                points.every(
                    (point) =>
                        point &&
                        Number.isFinite(point.x) &&
                        Number.isFinite(point.y) &&
                        point.x >= 0 &&
                        point.x <= 1 &&
                        point.y >= 0 &&
                        point.y <= 1
                );
            const annotationKey = `${screenOwnerId}:${annotationId}`;
            const annotation = roomAnnotations.get(annotationKey);
            if (action === 'move') {
                if (
                    !validId ||
                    !validPoints ||
                    !annotation ||
                    (socket.id !== annotation.drawerId && socket.id !== screenOwnerId)
                ) {
                    return;
                }
                annotation.points = points;
                await sendToRoom(room_id, socket.id, 'videoDrawing', {
                    type,
                    action,
                    screenOwnerId,
                    annotationId,
                    points,
                });
                return;
            }
            if (action === 'delete') {
                if (!validId || !annotation || (socket.id !== annotation.drawerId && socket.id !== screenOwnerId)) {
                    return;
                }
                roomAnnotations.delete(annotationKey);
                await sendToRoom(room_id, socket.id, 'videoDrawing', {
                    type,
                    action,
                    screenOwnerId,
                    annotationId,
                });
                return;
            }

            const validTool = ['pencil', 'highlighter', 'circle'].includes(tool);
            const validColor = typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color);
            const validWidth = Number.isFinite(width) && width >= 0.001 && width <= 0.05;
            if (
                action !== 'create' ||
                !validId ||
                !validTool ||
                !validColor ||
                !validWidth ||
                !validPoints ||
                roomAnnotations.has(annotationKey) ||
                roomAnnotations.size >= 500
            ) {
                return;
            }

            const newAnnotation = {
                annotationId,
                drawerId: socket.id,
                screenOwnerId,
                tool,
                color,
                width,
                points,
            };
            roomAnnotations.set(annotationKey, newAnnotation);
            await sendToRoom(room_id, socket.id, 'videoDrawing', { type, action, ...newAnnotation });
            return;
        }

        if (type === 'text') {
            if (typeof annotationId !== 'string' || annotationId.length === 0 || annotationId.length > 100) {
                if (action !== 'clear') return;
            }
            const roomAnnotations = (videoTextAnnotations[room_id] ||= new Map());
            const annotationKey = `${screenOwnerId}:${annotationId}`;
            const validPosition = Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1 && y >= 0 && y <= 1;

            if (action === 'create') {
                if (
                    typeof text !== 'string' ||
                    text.length === 0 ||
                    text.length > 80 ||
                    !validPosition ||
                    roomAnnotations.has(annotationKey) ||
                    roomAnnotations.size >= 200
                ) {
                    return;
                }
                const annotation = { annotationId, drawerId: socket.id, screenOwnerId, text, x, y };
                roomAnnotations.set(annotationKey, annotation);
                await sendToRoom(room_id, socket.id, 'videoDrawing', { type: 'text', action, ...annotation });
                return;
            }

            if (action === 'clear') {
                if (socket.id !== screenOwnerId) return;
                for (const [key, annotation] of roomAnnotations) {
                    if (annotation.screenOwnerId === screenOwnerId) roomAnnotations.delete(key);
                }
                await sendToRoom(room_id, socket.id, 'videoDrawing', { type: 'text', action, screenOwnerId });
                return;
            }

            const annotation = roomAnnotations.get(annotationKey);
            if (!annotation || (socket.id !== annotation.drawerId && socket.id !== screenOwnerId)) return;
            if (action === 'move') {
                if (!validPosition) return;
                annotation.x = x;
                annotation.y = y;
                await sendToRoom(room_id, socket.id, 'videoDrawing', {
                    type: 'text',
                    action,
                    screenOwnerId,
                    annotationId,
                    x,
                    y,
                });
                return;
            }
            if (action === 'delete') {
                roomAnnotations.delete(annotationKey);
                await sendToRoom(room_id, socket.id, 'videoDrawing', {
                    type: 'text',
                    action,
                    screenOwnerId,
                    annotationId,
                });
            }
            return;
        }

        if (!Array.isArray(points) || points.length === 0 || points.length > 128) return;

        const validPoints = points.every(
            (point) =>
                point &&
                Number.isFinite(point.x) &&
                Number.isFinite(point.y) &&
                point.x >= 0 &&
                point.x <= 1 &&
                point.y >= 0 &&
                point.y <= 1
        );
        if (!validPoints) return;

        await sendToRoom(room_id, socket.id, 'videoDrawing', {
            type: 'pen',
            drawerId: socket.id,
            screenOwnerId,
            points,
            end: Boolean(end),
        });
    });

    /**
     * Add peers to channel
     * @param {string} channel room id
     */
    async function addPeerTo(channel) {
        for (let id in channels[channel]) {
            const existingSocket = channels[channel][id];
            if (!existingSocket?.connected) {
                log.warn('Skipping stale disconnected peer in addPeerTo', { channel, id });
                continue;
            }
            // offer false
            await existingSocket.emit('addPeer', {
                peer_id: socket.id,
                peers: peers[channel],
                should_create_offer: false,
                iceServers: iceServers,
            });
            // offer true
            socket.emit('addPeer', {
                peer_id: id,
                peers: peers[channel],
                should_create_offer: true,
                iceServers: iceServers,
            });
            log.debug('[' + socket.id + '] emit addPeer [' + id + ']');
        }
        for (const annotation of videoTextAnnotations[channel]?.values() || []) {
            socket.emit('videoDrawing', { type: 'text', action: 'create', ...annotation });
        }
        for (const annotation of videoDrawingAnnotations[channel]?.values() || []) {
            socket.emit('videoDrawing', { type: 'annotation', action: 'create', ...annotation });
        }
    }

    /**
     * Remove peers from channel
     * @param {string} channel room id
     */
    async function removePeerFrom(channel, socket, reason = 'unknown') {
        if (!(channel in socket.channels)) {
            return log.debug('[' + socket.id + '] [Warning] not in ', channel);
        }
        try {
            // Handle WebHook
            if (webhook.enabled) {
                const data = {
                    timestamp: log.getDateTime(false),
                    room_id: channel,
                    peer: socket.channels[channel],
                    reason: reason,
                };
                // Trigger a POST request when a user disconnects
                axios
                    .post(webhook.url, { event: 'disconnect', data }, { timeout: 5000 }) // 5 second timeout
                    .then((response) => log.debug('Disconnect event tracked:', response.data))
                    .catch((error) => log.error('Error tracking disconnect event:', error.message));
            }

            const roomAnnotations = videoTextAnnotations[channel];
            if (roomAnnotations) {
                for (const [key, annotation] of roomAnnotations) {
                    if (annotation.screenOwnerId === socket.id) {
                        roomAnnotations.delete(key);
                    } else if (annotation.drawerId === socket.id) {
                        roomAnnotations.delete(key);
                        await sendToRoom(channel, socket.id, 'videoDrawing', {
                            type: 'text',
                            action: 'delete',
                            screenOwnerId: annotation.screenOwnerId,
                            annotationId: annotation.annotationId,
                        });
                    }
                }
            }
            const roomDrawingAnnotations = videoDrawingAnnotations[channel];
            if (roomDrawingAnnotations) {
                for (const [key, annotation] of roomDrawingAnnotations) {
                    if (annotation.screenOwnerId === socket.id) {
                        roomDrawingAnnotations.delete(key);
                    }
                }
            }

            delete socket.channels[channel];
            delete channels[channel][socket.id];
            delete peers[channel][socket.id]; // delete peer data from the room

            if (getPeerCount(channel) === 0) {
                delete peers[channel];
                delete presenters[channel];
                delete channels[channel]; // Clean up channels to prevent memory leak
                delete wbLocks[channel]; // Clean up whiteboard lock state
                delete wbParticipantNames[channel]; // Clean up whiteboard participant attribution state
                delete roomMediaPermissions[channel]; // Clean up room media permissions state
                delete videoTextAnnotations[channel]; // Clean up persistent screen annotation state
                delete videoDrawingAnnotations[channel]; // Clean up persistent screen drawing state
                pruneStaleRoomRoleHistory();
            }
        } catch (err) {
            log.error('Remove Peer', toJson(err));
        }

        const activeRooms = getActiveRooms();

        log.debug('[removePeerFrom] - active rooms and peers count', activeRooms);

        log.debug('[removePeerFrom] - connected presenters grp by roomId', presenters);

        log.debug('[removePeerFrom] - connected peers grp by roomId', peers);

        for (let id in channels[channel]) {
            await channels[channel][id].emit('removePeer', { peer_id: socket.id });
            socket.emit('removePeer', { peer_id: id });
            log.debug('[' + socket.id + '] emit removePeer [' + id + ']');
        }

        if (!OIDC.enabled && hostCfg.protected) {
            hostCfg.authenticated = false;
            removeIP(socket);
        }
    }

    /**
     * Object to Json
     * @param {object} data object
     * @returns {json} indent 4 spaces
     */
    function toJson(data) {
        return JSON.stringify(data, null, 4); // "\t"
    }

    /**
     * Send async data to all peers in the same room except yourself
     * @param {string} room_id id of the room to send data
     * @param {string} socket_id socket id of peer that send data
     * @param {string} msg message to send to the peers in the same room
     * @param {object} config data to send to the peers in the same room
     */
    async function sendToRoom(room_id, socket_id, msg, config = {}) {
        for (let peer_id in channels[room_id]) {
            // not send data to myself
            if (peer_id != socket_id) {
                await channels[room_id][peer_id].emit(msg, config);
                //console.log('Send to room', { msg: msg, config: config });
            }
        }
    }

    /**
     * Send async data to specified peer
     * @param {string} peer_id id of the peer to send data
     * @param {object} sockets all peers connections
     * @param {string} msg message to send to the peer in the same room
     * @param {object} config data to send to the peer in the same room
     */
    async function sendToPeer(peer_id, sockets, msg, config = {}) {
        if (peer_id in sockets) {
            await sockets[peer_id].emit(msg, config);
            //console.log('Send to peer', { msg: msg, config: config });
        }
    }
}); // end [sockets.on-connect]

/**
 * Check if valid filename
 * @param {string} fileName
 * @returns boolean
 */
function isValidFileName(fileName) {
    const invalidChars = /[\\\/\?\*\|:"<>]/;
    return !invalidChars.test(fileName);
}

/**
 * Check if valid URL
 * Rejects non-http(s) schemes and, to prevent browser-side SSRF, any host
 * that is localhost or a private / loopback / link-local / reserved IP.
 * @param {string} str to check
 * @returns boolean true/false
 */
function isValidHttpURL(input) {
    try {
        const url = new URL(input);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
        const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
        if (!host) return false;
        if (host === 'localhost' || host.endsWith('.localhost')) return false;
        if (Validate.isPrivateOrLoopbackHost(host)) return false;
        return true;
    } catch (_) {
        return false;
    }
}

/**
 * get Peer geo Location using GeoJS
 * https://www.geojs.io/docs/v1/endpoints/geo/
 *
 * @param {string} ip
 * @returns json
 */
async function getPeerGeoLocation(ip) {
    const endpoint = `https://get.geojs.io/v1/ip/geo/${ip}.json`;
    log.debug('Get peer geo', { ip: ip, endpoint: endpoint });
    return axios
        .get(endpoint)
        .then((response) => response.data)
        .catch((error) => log.error(error));
}

/**
 * Check if a socket is a joined peer of the given room.
 * Room broadcasts (message, caption, peerStatus, fileInfo, videoPlayer, ...)
 * must be authorized against the server-controlled socket.id so a socket that
 * never joined the room cannot inject events into it (cross-room injection).
 * @param {string} room_id
 * @param {string} socket_id server-controlled socket.id of the caller
 * @returns {boolean}
 */
function isPeerInRoom(room_id, socket_id) {
    return !!(room_id && peers[room_id] && peers[room_id][socket_id]);
}

/**
 * Omit the peer_uuid from the broadcast configuration and its nested data object if present.
 * @param {object} config broadcast configuration object
 * @returns {object} broadcast configuration object with peer_uuid omitted
 */
function omitPeerUuid(config) {
    const broadcast = { ...config };
    delete broadcast.peer_uuid;

    if (broadcast.data && typeof broadcast.data === 'object' && !Array.isArray(broadcast.data)) {
        broadcast.data = { ...broadcast.data };
        delete broadcast.data.peer_uuid;
    }

    return broadcast;
}

/**
 * Check if peer is Presenter
 * @param {string} room_id
 * @param {string} peer_id
 * @param {string} peer_name
 * @param {string} peer_uuid
 * @returns boolean
 */
function isPeerPresenter(room_id, peer_id, peer_name, peer_uuid) {
    try {
        // peer_id MUST be the server-controlled socket.id of the caller.
        // Never trust a client-supplied peer_id, peer_name, or peer_uuid for
        // authorization decisions: look up the stored presenter entry by
        // socket.id and require both peer_name and peer_uuid to match what
        // was recorded at join time.
        const roomPresentersMap = presenters[room_id];
        const stored = roomPresentersMap && roomPresentersMap[peer_id];

        if (!stored) {
            log.debug('[' + peer_id + '] isPeerPresenter - no stored presenter entry for caller', {
                peer_name: peer_name,
            });
            return false;
        }

        const isPresenter =
            typeof stored === 'object' &&
            stored.is_presenter === true &&
            stored.peer_name === peer_name &&
            stored.peer_uuid === peer_uuid;

        log.debug('[' + peer_id + '] isPeerPresenter', { stored, isPresenter });

        return isPresenter;
    } catch (err) {
        log.error('isPeerPresenter', err);
        return false;
    }
}

/**
 * Check if peer is the Primary Host of the room
 * @param {string} room_id
 * @param {string} peer_id
 * @param {string} peer_name
 * @param {string} peer_uuid
 * @returns {boolean}
 */
function isPeerHost(room_id, peer_id, peer_name, peer_uuid) {
    try {
        const stored = presenters[room_id]?.[peer_id];
        return Boolean(
            stored &&
            typeof stored === 'object' &&
            stored.is_presenter === true &&
            stored.is_host === true &&
            stored.peer_name === peer_name &&
            stored.peer_uuid === peer_uuid
        );
    } catch (err) {
        log.error('isPeerHost', err);
        return false;
    }
}

/**
 * Check if peer is present in the host users
 * @param {string} username
 * @param {string} password
 * @returns Boolean true/false
 */
function isAuthPeer(username, password) {
    return (
        Array.isArray(hostCfg.users) &&
        hostCfg.users.some(
            (user) =>
                user &&
                typeof user.username === 'string' &&
                typeof user.password === 'string' &&
                timingSafeEqualStr(user.username, username) &&
                timingSafeEqualStr(user.password, password)
        )
    );
}

/**
 * Check if valid JWT token
 * @param {string} token
 * @returns boolean
 */
async function isValidToken(token) {
    return new Promise((resolve, reject) => {
        jwt.verify(token, jwtCfg.JWT_KEY, (err, decoded) => {
            if (err) {
                // Token is invalid
                resolve(false);
            } else {
                // Token is valid
                resolve(true);
            }
        });
    });
}

/**
 * Encode JWT token payload
 * @param {object} token
 * @returns
 */
function encodeToken(token) {
    if (!token) return '';

    const { username = 'username', password = 'password', presenter = false, expire } = token;

    const expireValue = expire || jwtCfg.JWT_EXP;

    // Constructing payload
    const payload = {
        username: String(username),
        password: String(password),
        presenter: String(presenter),
    };

    // Encrypt payload using AES encryption
    const payloadString = JSON.stringify(payload);
    const encryptedPayload = CryptoJS.AES.encrypt(payloadString, jwtCfg.JWT_KEY).toString();

    // Constructing JWT token
    const jwtToken = jwt.sign({ data: encryptedPayload }, jwtCfg.JWT_KEY, { expiresIn: expireValue });

    return jwtToken;
}

/**
 * Decode JWT Payload data
 * @param {object} jwtToken
 * @returns mixed
 */
function decodeToken(jwtToken) {
    if (!jwtToken) return null;

    // Verify and decode the JWT token
    const decodedToken = jwt.verify(jwtToken, jwtCfg.JWT_KEY);
    if (!decodedToken || !decodedToken.data) {
        throw new Error('Invalid token');
    }

    // Decrypt the payload using AES decryption
    const decryptedPayload = CryptoJS.AES.decrypt(decodedToken.data, jwtCfg.JWT_KEY).toString(CryptoJS.enc.Utf8);

    // Parse the decrypted payload as JSON
    const payload = JSON.parse(decryptedPayload);

    return payload;
}

/**
 * Get All connected peers count grouped by roomId
 * @return {object} array
 */
function getActiveRooms() {
    const roomPeersArray = [];
    // Iterate through each room
    for (const roomId in peers) {
        if (peers.hasOwnProperty(roomId)) {
            // Get the count of peers in the current room
            const peersCount = getPeerCount(roomId);
            roomPeersArray.push({
                roomId: roomId,
                peersCount: peersCount,
            });
        }
    }
    return roomPeersArray;
}

const AUTH_COOKIE_NAME = 'yfm_auth';

/**
 * Parse Cookie header into key/value map
 * @param {string} cookieHeader
 * @returns {object}
 */
function parseCookies(cookieHeader) {
    const cookies = {};
    if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
    for (const part of cookieHeader.split(';')) {
        const eqIdx = part.indexOf('=');
        if (eqIdx === -1) continue;
        const key = part.slice(0, eqIdx).trim();
        const rawVal = part.slice(eqIdx + 1).trim();
        if (!key) continue;
        try {
            cookies[key] = decodeURIComponent(rawVal);
        } catch {
            cookies[key] = rawVal;
        }
    }
    return cookies;
}

/**
 * Get auth JWT token from HTTP request cookie
 * @param {object} req
 * @returns {string|null}
 */
function getAuthTokenFromRequest(req) {
    const cookies = parseCookies(req?.headers?.cookie);
    return cookies[AUTH_COOKIE_NAME] || null;
}

/**
 * Get auth JWT token from Socket.IO handshake cookie
 * @param {object} socket
 * @returns {string|null}
 */
function getAuthTokenFromSocket(socket) {
    const cookies = parseCookies(socket?.handshake?.headers?.cookie);
    return cookies[AUTH_COOKIE_NAME] || null;
}

/**
 * Set HttpOnly auth cookie on login response
 * @param {object} res
 * @param {object} req
 * @param {string} token
 */
function setAuthCookie(res, req, token) {
    res.cookie(AUTH_COOKIE_NAME, token, {
        httpOnly: true,
        sameSite: 'lax',
        secure: Boolean(req?.secure),
        path: '/',
    });
}

/**
 * Clear HttpOnly auth cookie on logout
 * @param {object} res
 */
function clearAuthCookie(res) {
    res.clearCookie(AUTH_COOKIE_NAME, {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
    });
}

/**
 * Validate redirect target is a safe relative internal path
 * @param {string} target
 * @returns {string}
 */
function getSafeRedirectTarget(target) {
    if (typeof target === 'string' && /^\/(?!\/|\\)/.test(target)) {
        return target;
    }
    return '/';
}

const HOST_KEYS_COOKIE_NAME = 'yfm_host_keys';

function timingSafeEqualStr(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function getHostKeysFromCookieHeader(cookieHeader) {
    const cookies = parseCookies(cookieHeader);
    const raw = cookies[HOST_KEYS_COOKIE_NAME];
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

function setHostKeyCookie(res, req, roomId, hostSecret) {
    if (!roomId || !hostSecret) return;
    const existing = getHostKeysFromCookieHeader(req?.headers?.cookie);
    const updated = { ...existing, [roomId]: hostSecret };
    // Keep cookie size bounded to the most recent 20 scheduled rooms
    const keys = Object.keys(updated);
    if (keys.length > 20) {
        for (const k of keys.slice(0, keys.length - 20)) {
            delete updated[k];
        }
    }
    res.cookie(HOST_KEYS_COOKIE_NAME, JSON.stringify(updated), {
        httpOnly: true,
        sameSite: 'lax',
        secure: Boolean(req?.secure),
        path: '/',
    });
}

function getRequestOrigin(req) {
    const forwardedProto =
        trustProxy && req?.headers?.['x-forwarded-proto']
            ? String(req.headers['x-forwarded-proto']).split(',')[0].trim()
            : null;
    const protocol = forwardedProto || (req?.secure ? 'https' : 'http');
    const reqHost = req?.headers?.host;
    if (reqHost && typeof reqHost === 'string') {
        return `${protocol}://${reqHost}`;
    }
    return config.server.host;
}

async function getAuthenticatedIdentity(req) {
    if (OIDC.enabled && req.oidc?.isAuthenticated()) {
        const oidcUser = req.oidc.user?.preferred_username || req.oidc.user?.email || req.oidc.user?.sub || null;
        return { authenticated: true, username: oidcUser, isPresenter: true };
    }
    const token = getAuthTokenFromRequest(req) || (typeof req?.query?.token === 'string' ? req.query.token : null);
    if (!token) return { authenticated: false, username: null, isPresenter: false };
    try {
        const valid = await isValidToken(token);
        if (!valid) return { authenticated: false, username: null, isPresenter: false };
        const payload = decodeToken(token);
        if (!payload) return { authenticated: false, username: null, isPresenter: false };
        const { username, password, presenter } = checkXSS(payload);
        if (!isAuthPeer(username, password)) {
            return { authenticated: false, username: null, isPresenter: false };
        }
        return {
            authenticated: true,
            username: username || null,
            isPresenter: presenter === '1' || presenter === 'true',
        };
    } catch {
        return { authenticated: false, username: null, isPresenter: false };
    }
}

async function isScheduledMeetingHost(req, meeting) {
    if (!meeting) return false;
    const queryHostKey = typeof req?.query?.hostKey === 'string' ? req.query.hostKey : '';
    const headerHostKey = typeof req?.headers?.['x-host-key'] === 'string' ? req.headers['x-host-key'] : '';
    const cookieHostKeys = getHostKeysFromCookieHeader(req?.headers?.cookie);
    const cookieHostKey = typeof cookieHostKeys[meeting.roomId] === 'string' ? cookieHostKeys[meeting.roomId] : '';

    if (
        timingSafeEqualStr(queryHostKey, meeting.hostSecret) ||
        timingSafeEqualStr(headerHostKey, meeting.hostSecret) ||
        timingSafeEqualStr(cookieHostKey, meeting.hostSecret)
    ) {
        return true;
    }

    const identity = await getAuthenticatedIdentity(req);
    if (identity.authenticated) {
        if (meeting.createdBy && identity.username) {
            return identity.username === meeting.createdBy;
        }
        return true;
    }

    return false;
}

function isScheduledMeetingHostSocket(socket, joinConfig, meeting, authenticatedUsername) {
    if (!meeting) return false;
    const cfgHostKey = typeof joinConfig?.host_key === 'string' ? joinConfig.host_key : '';
    const cookieHostKeys = getHostKeysFromCookieHeader(socket?.handshake?.headers?.cookie);
    const cookieHostKey = typeof cookieHostKeys[meeting.roomId] === 'string' ? cookieHostKeys[meeting.roomId] : '';

    if (timingSafeEqualStr(cfgHostKey, meeting.hostSecret) || timingSafeEqualStr(cookieHostKey, meeting.hostSecret)) {
        return true;
    }

    if (authenticatedUsername) {
        if (meeting.createdBy) {
            return authenticatedUsername === meeting.createdBy;
        }
        return true;
    }

    return false;
}

/**
 * Verify if the current HTTP request carries a valid authenticated host session
 * @param {object} req
 * @returns {Promise<boolean>}
 */
async function isAuthenticatedRequest(req) {
    if (OIDC.enabled && req.oidc?.isAuthenticated()) return true;
    const token = getAuthTokenFromRequest(req);
    if (!token) return false;
    try {
        const valid = await isValidToken(token);
        if (!valid) return false;
        const payload = decodeToken(token);
        if (!payload) return false;
        const { username, password } = checkXSS(payload);
        return Boolean(isAuthPeer(username, password));
    } catch {
        return false;
    }
}

/**
 * Check if Allowed Room Access
 * @param {string} logMessage
 * @param {object} req
 * @param {object} hostCfg
 * @param {object} peers
 * @param {string} roomId
 * @returns {Promise<boolean>}
 */
async function isAllowedRoomAccess(logMessage, req, hostCfg, peers, roomId) {
    const scheduledMeeting = scheduledMeetings.getByRoomId(roomId);
    if (scheduledMeeting && scheduledMeetings.isBeforeStartTime(scheduledMeeting)) {
        const isHost = await isScheduledMeetingHost(req, scheduledMeeting);
        if (!isHost) {
            log.debug(logMessage, {
                roomId,
                scheduledBlocked: true,
                scheduledAt: scheduledMeeting.scheduledAt,
                allowRoomAccess: false,
            });
            return false;
        }
    }

    const OIDCUserAuthenticated = OIDC.enabled && req.oidc.isAuthenticated();
    const OIDCAllowRoomCreationForAuthUsers = OIDC.allowRoomCreationForAuthUsers;
    const hostUserAuthenticated = hostCfg.protected && (await isAuthenticatedRequest(req));
    const roomExist = roomId in peers;
    const roomCount = Object.keys(peers).length;

    const allowRoomAccess =
        (!hostCfg.protected && !OIDC.enabled) || // No host protection and OIDC mode enabled (default)
        (OIDCUserAuthenticated && roomExist) || // User authenticated via OIDC and room Exist
        hostUserAuthenticated || // User authenticated via Login cookie
        (OIDCUserAuthenticated && roomCount === 0) || // User authenticated joins the first room
        (OIDCUserAuthenticated && OIDCAllowRoomCreationForAuthUsers) || // Allow room creation if authenticated via OIDC
        roomExist; // User Or Guest join an existing Room

    log.debug(logMessage, {
        OIDCUserAuthenticated: OIDCUserAuthenticated,
        hostUserAuthenticated: hostUserAuthenticated,
        roomExist: roomExist,
        roomCount: roomCount,
        extraInfo: {
            roomId: roomId,
            OIDCUserEnabled: OIDC.enabled,
            hostProtected: hostCfg.protected,
            hostAuthenticated: hostUserAuthenticated,
            OIDCAllowRoomCreationForAuthUsers,
        },
        allowRoomAccess: allowRoomAccess,
    });

    return allowRoomAccess;
}

/**
 * Get ip
 * Honours the X-Forwarded-For header only when Express has been configured
 * with a `trust proxy` setting that matches the deployment topology. Reading
 * the header directly from req.headers would let any client spoof its source
 * address and bypass security controls such as the IP allow-list.
 * @param {object} req
 * @returns string ip
 */
function getIP(req) {
    return req.ip || req.socket?.remoteAddress;
}

/**
 * Get IP from socket
 * Same rationale as getIP(): rely on the address that the underlying
 * transport observed and only trust X-Forwarded-For when explicitly enabled
 * via the trust proxy configuration.
 * @param {object} socket
 * @returns string
 */
function getSocketIP(socket) {
    if (trustProxy) {
        const forwarded = socket.handshake.headers['x-forwarded-for'] || socket.handshake.headers['X-Forwarded-For'];
        if (forwarded) {
            return forwarded.split(',')[0].trim();
        }
    }
    return socket.handshake.address;
}

/**
 * Check if auth ip
 * @param {string} ip
 * @returns boolean
 */
function allowedIP(ip) {
    const authorizedIPs = authHost.getAuthorizedIPs();
    const authorizedIP = authHost.isAuthorizedIP(ip);
    log.info('Allowed IPs', { ip: ip, authorizedIP: authorizedIP, authorizedIPs: authorizedIPs });
    return authHost != null && authorizedIP;
}

/**
 * Remove hosts auth ip on socket disconnect
 * @param {object} socket
 */
function removeIP(socket) {
    if (hostCfg.protected) {
        const ip = getSocketIP(socket);
        log.debug('[removeIP] - Host protected check ip', { ip: ip });
        if (ip && allowedIP(ip)) {
            authHost.deleteIP(ip);
            hostCfg.authenticated = false;
            log.info('[removeIP] - Remove IP from auth', {
                ip: ip,
                authorizedIps: authHost.getAuthorizedIPs(),
            });
        }
    }
}

/**
 * Cleanup HTML injector when the application is shutting down
 */
process.on('SIGINT', () => {
    log.debug('PROCESS', 'SIGINT');
    htmlInjector.cleanup();
    process.exit();
});

process.on('SIGTERM', () => {
    log.debug('PROCESS', 'SIGTERM');
    htmlInjector.cleanup();
    process.exit();
});
