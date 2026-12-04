'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { v4: uuidV4 } = require('uuid');
const checkXSS = require('./xss');
const Validate = require('./validate');

const SHORT_CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const SHORT_CODE_LENGTH = 6;

const RESERVED_SLUGS = new Set([
    'about',
    'activeRooms',
    'activerooms',
    'api',
    'auth',
    'brand',
    'buttons',
    'customizeRoom',
    'customizeroom',
    'favicon.ico',
    'icetest',
    'images',
    'isRoomActive',
    'isWidgetRoomActive',
    'join',
    'js',
    'css',
    'lang',
    'logged',
    'login',
    'logout',
    'm',
    'mattermost',
    'newcall',
    'privacy',
    'profile',
    'robots.txt',
    'schedule',
    'slack',
    'sounds',
    'sponsors',
    'stats',
    'svg',
    'themes',
    'views',
]);

class ScheduledMeetingsStore {
    constructor(storePath = null) {
        this.storePath =
            storePath ||
            process.env.SCHEDULE_STORE_PATH ||
            path.join(__dirname, '..', 'data', 'scheduledMeetings.json');
        this.meetings = new Map();
        this.byShortCode = new Map();
        this.byRoomId = new Map();
        this._load();
    }

    _load() {
        try {
            if (!fs.existsSync(this.storePath)) {
                return;
            }
            const raw = fs.readFileSync(this.storePath, 'utf-8');
            if (!raw.trim()) return;
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed)) return;
            for (const item of parsed) {
                if (item && item.id && item.shortCode && item.roomId && Number.isFinite(item.scheduledAtMs)) {
                    this.meetings.set(item.id, item);
                    this.byShortCode.set(String(item.shortCode).toLowerCase(), item.id);
                    this.byRoomId.set(String(item.roomId), item.id);
                }
            }
        } catch (err) {
            // Start cleanly if store file is missing or unreadable
        }
    }

    _save() {
        const dir = path.dirname(this.storePath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        const data = Array.from(this.meetings.values());
        const tmpPath = `${this.storePath}.${process.pid}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
        fs.renameSync(tmpPath, this.storePath);
    }

    _generateShortCode() {
        for (let attempt = 0; attempt < 30; attempt++) {
            let code = '';
            const bytes = crypto.randomBytes(SHORT_CODE_LENGTH);
            for (let i = 0; i < SHORT_CODE_LENGTH; i++) {
                code += SHORT_CODE_ALPHABET[bytes[i] % SHORT_CODE_ALPHABET.length];
            }
            if (!RESERVED_SLUGS.has(code) && !this.byShortCode.has(code) && !this.byRoomId.has(code)) {
                return code;
            }
        }
        return crypto.randomBytes(4).toString('hex');
    }

    _sanitizeRoomId(rawRoomId, title, shortCode) {
        if (rawRoomId && typeof rawRoomId === 'string') {
            const cleaned = checkXSS(rawRoomId)
                .trim()
                .replace(/\s+/g, '-')
                .replace(/[^a-zA-Z0-9_-]/g, '')
                .slice(0, 64);
            if (cleaned) {
                return cleaned;
            }
        }
        const slug = String(title || 'yfm-meeting')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 28);
        return `${slug || 'yfm-meeting'}-${shortCode}`;
    }

    _isValidTimeZone(tz) {
        if (!tz || typeof tz !== 'string') return false;
        try {
            Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
            return true;
        } catch {
            return false;
        }
    }

    create(input = {}) {
        const rawTitle = checkXSS(String(input.title || '')).trim();
        if (!rawTitle) {
            throw new Error('Meeting title is required.');
        }
        const title = rawTitle.slice(0, 120);

        const scheduledDate = new Date(input.scheduledAt);
        const scheduledAtMs = scheduledDate.getTime();
        if (!Number.isFinite(scheduledAtMs)) {
            throw new Error('Valid scheduled date and time is required.');
        }

        // Allow a 60-second grace window for clock/submit latency
        if (scheduledAtMs < Date.now() - 60 * 1000) {
            throw new Error('Scheduled time must be in the future.');
        }

        let durationMinutes = null;
        if (input.durationMinutes !== undefined && input.durationMinutes !== null && input.durationMinutes !== '') {
            const parsedDuration = Number(input.durationMinutes);
            if (!Number.isFinite(parsedDuration) || parsedDuration < 5 || parsedDuration > 1440) {
                throw new Error('Duration must be between 5 and 1440 minutes.');
            }
            durationMinutes = Math.round(parsedDuration);
        }

        const hostName = checkXSS(String(input.hostName || '')).trim().slice(0, 64);
        const description = checkXSS(String(input.description || '')).trim().slice(0, 500);
        const timezone = this._isValidTimeZone(input.timezone) ? input.timezone : 'UTC';
        const shortCode = this._generateShortCode();

        const requestedRoomId = input.roomId ? String(input.roomId) : '';
        if (requestedRoomId && !Validate.isValidRoomName(requestedRoomId)) {
            throw new Error('Invalid room name.');
        }

        let roomId = this._sanitizeRoomId(requestedRoomId, title, shortCode);
        if (RESERVED_SLUGS.has(roomId.toLowerCase()) || !Validate.isValidRoomName(roomId)) {
            throw new Error('Please choose a different room name.');
        }

        if (this.byRoomId.has(roomId)) {
            if (requestedRoomId.trim()) {
                throw new Error('A meeting is already scheduled for this room name. Please choose another.');
            }
            roomId = `${roomId}-${crypto.randomBytes(2).toString('hex')}`;
        }

        const meeting = {
            id: uuidV4(),
            shortCode,
            roomId,
            title,
            hostName,
            description,
            scheduledAt: new Date(scheduledAtMs).toISOString(),
            scheduledAtMs,
            durationMinutes,
            timezone,
            createdBy: input.createdBy ? String(input.createdBy) : null,
            hostSecret: crypto.randomBytes(16).toString('hex'),
            createdAt: new Date().toISOString(),
        };

        this.meetings.set(meeting.id, meeting);
        this.byShortCode.set(shortCode.toLowerCase(), meeting.id);
        this.byRoomId.set(roomId, meeting.id);
        this._save();

        return meeting;
    }

    getById(id) {
        if (!id) return null;
        return this.meetings.get(String(id)) || null;
    }

    getByShortCode(code) {
        if (!code || typeof code !== 'string') return null;
        const id = this.byShortCode.get(code.trim().toLowerCase());
        return id ? this.meetings.get(id) || null : null;
    }

    getByRoomId(roomId) {
        if (!roomId || typeof roomId !== 'string') return null;
        const id = this.byRoomId.get(roomId.trim());
        return id ? this.meetings.get(id) || null : null;
    }

    list({ createdBy = null } = {}) {
        const items = Array.from(this.meetings.values()).filter((m) => {
            if (createdBy && m.createdBy && m.createdBy !== createdBy) {
                return false;
            }
            return true;
        });
        items.sort((a, b) => a.scheduledAtMs - b.scheduledAtMs);
        return items;
    }

    delete(id) {
        const meeting = this.getById(id);
        if (!meeting) return false;
        this.meetings.delete(meeting.id);
        this.byShortCode.delete(String(meeting.shortCode).toLowerCase());
        this.byRoomId.delete(meeting.roomId);
        this._save();
        return true;
    }

    isBeforeStartTime(meeting, nowMs = Date.now()) {
        if (!meeting || !Number.isFinite(meeting.scheduledAtMs)) return false;
        return nowMs < meeting.scheduledAtMs;
    }

    formatScheduledDateTime(meeting) {
        const tz = this._isValidTimeZone(meeting.timezone) ? meeting.timezone : 'UTC';
        try {
            const formatted = new Intl.DateTimeFormat('en-US', {
                timeZone: tz,
                weekday: 'short',
                year: 'numeric',
                month: 'short',
                day: 'numeric',
                hour: 'numeric',
                minute: '2-digit',
                hour12: true,
                timeZoneName: 'short',
            }).format(new Date(meeting.scheduledAtMs));
            return formatted;
        } catch {
            return new Date(meeting.scheduledAtMs).toUTCString();
        }
    }

    buildInvitationMessage(meeting, shortUrl) {
        const formattedTime = this.formatScheduledDateTime(meeting);
        const lines = [];
        lines.push(`You are invited to a YFM Webinar meeting.`);
        lines.push('');
        lines.push(`Topic: ${meeting.title}`);
        if (meeting.hostName) {
            lines.push(`Host: ${meeting.hostName}`);
        }
        lines.push(`Time: ${formattedTime}`);
        if (meeting.durationMinutes) {
            lines.push(`Duration: ${meeting.durationMinutes} minutes`);
        }
        if (meeting.description) {
            lines.push(`Agenda: ${meeting.description}`);
        }
        lines.push('');
        lines.push(`Join Meeting (Short Link): ${shortUrl}`);
        lines.push('');
        lines.push(`Note: Participants can join only when the scheduled meeting time begins.`);
        return lines.join('\n');
    }

    toPublicMetadata(meeting, nowMs = Date.now()) {
        if (!meeting) return null;
        return {
            scheduled: true,
            roomId: meeting.roomId,
            shortCode: meeting.shortCode,
            title: meeting.title,
            hostName: meeting.hostName,
            description: meeting.description,
            scheduledAt: meeting.scheduledAt,
            scheduledAtMs: meeting.scheduledAtMs,
            durationMinutes: meeting.durationMinutes,
            timezone: meeting.timezone,
            formattedTime: this.formatScheduledDateTime(meeting),
            beforeStartTime: this.isBeforeStartTime(meeting, nowMs),
            serverNowMs: nowMs,
        };
    }
}

module.exports = {
    ScheduledMeetingsStore,
    RESERVED_SLUGS,
};
