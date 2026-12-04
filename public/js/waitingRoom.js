'use strict';

const pathParts = window.location.pathname.split('/');
const roomId = pathParts[pathParts.length - 1];
const statusEl = document.getElementById('waitingStatus');
const loginLink = document.getElementById('loginLink');
const waitingRoomNameEl = document.getElementById('waitingRoomName');
const waitingRoomNameText = document.getElementById('waitingRoomNameText');
const waitingElapsedText = document.getElementById('waitingElapsedText');
const waitingHeadingEl = document.getElementById('waitingRoomHeading');
const waitingDescEl = document.getElementById('waitingRoomDescription');
const waitingScheduleBox = document.getElementById('waitingScheduleBox');
const waitingScheduleTitle = document.getElementById('waitingScheduleTitle');
const waitingScheduleTimeText = document.getElementById('waitingScheduleTimeText');
const waitingCountdownEl = document.getElementById('waitingCountdown');
const pollInterval = 5000;

// Store the room in the session for auto-join from the landing page after successful login
window.sessionStorage.roomID = roomId;

let intervalId = null;
let roomActive = false;
const waitStartTime = Date.now();
let elapsedTimerId = null;
let scheduleState = null;
let serverClockOffsetMs = 0;
let countdownTimerId = null;
let checkTimeoutId = null;

if (roomId && roomId !== 'join') {
    waitingRoomNameText.textContent = roomId;
    waitingRoomNameEl.style.display = '';
}

function updateElapsedTime() {
    const seconds = Math.floor((Date.now() - waitStartTime) / 1000);
    if (seconds < 60) {
        waitingElapsedText.textContent = getWaitingRoomBrand('waitingRoomElapsedJust', 'Just started waiting');
    } else {
        const minutes = Math.floor(seconds / 60);
        const template = getWaitingRoomBrand('waitingRoomElapsedMinutes', 'Waiting for {minutes}');
        waitingElapsedText.textContent = template.replace(
            '{minutes}',
            minutes + (minutes === 1 ? ' minute' : ' minutes')
        );
    }
}
elapsedTimerId = setInterval(updateElapsedTime, 10000);

// Translate a UI string via the native i18n layer when active (falls back to English).
function translateWaitingText(text) {
    try {
        return window.i18n && typeof window.i18n.t === 'function' ? window.i18n.t(text, 'labels') : text;
    } catch (e) {
        return text;
    }
}

// Brand text (overridden by Brand.js if configured)
function getWaitingRoomBrand(key, fallback) {
    try {
        const value = (typeof brand !== 'undefined' && brand?.site?.[key]) || fallback;
        return translateWaitingText(value);
    } catch (e) {
        return translateWaitingText(fallback);
    }
}

// Set login link with room param so host returns to the room after login
if (roomId && roomId !== 'join') {
    loginLink.href = '/login?room=' + encodeURIComponent(roomId);
}

function flashCheckingState() {
    statusEl.textContent = getWaitingRoomBrand('waitingRoomStatus', 'Checking room status...');
    statusEl.classList.remove('ready');
    statusEl.classList.add('checking');
    setTimeout(() => statusEl.classList.remove('checking'), 600);
}

function formatScheduledLocalTime(ms) {
    try {
        return new Intl.DateTimeFormat(undefined, {
            weekday: 'short',
            year: 'numeric',
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
            hour12: true,
            timeZoneName: 'short',
        }).format(new Date(ms));
    } catch {
        return new Date(ms).toLocaleString();
    }
}

function formatCountdownDuration(ms) {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const days = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    if (days > 0) {
        return `Starts in ${days}d ${pad(hours)}:${pad(mins)}:${pad(secs)}`;
    }
    return `Starts in ${pad(hours)}:${pad(mins)}:${pad(secs)}`;
}

function updateScheduleCountdown() {
    if (!scheduleState || !scheduleState.scheduled || !scheduleState.scheduledAtMs) return;
    const estimatedServerNow = Date.now() + serverClockOffsetMs;
    const remainingMs = scheduleState.scheduledAtMs - estimatedServerNow;

    if (remainingMs > 0) {
        if (waitingCountdownEl) {
            waitingCountdownEl.textContent = formatCountdownDuration(remainingMs);
        }
        if (waitingHeadingEl) {
            waitingHeadingEl.textContent = 'Meeting scheduled';
        }
        if (waitingDescEl) {
            waitingDescEl.textContent =
                "This meeting hasn't started yet. Participants cannot join before the scheduled time. You'll join automatically when it begins.";
        }
        statusEl.textContent = 'Waiting for scheduled meeting time...';
    } else {
        if (waitingCountdownEl) {
            waitingCountdownEl.textContent = 'Scheduled time reached';
        }
        if (countdownTimerId) {
            clearInterval(countdownTimerId);
            countdownTimerId = null;
        }
        if (!roomActive) {
            checkRoom();
        }
    }
}

function applyScheduleInfo(data) {
    if (!data || !data.scheduled) return;
    scheduleState = data;
    if (typeof data.serverNowMs === 'number') {
        serverClockOffsetMs = data.serverNowMs - Date.now();
    }
    if (waitingScheduleBox) {
        waitingScheduleBox.style.display = '';
    }
    if (waitingScheduleTitle) {
        waitingScheduleTitle.textContent = data.title || roomId;
    }
    if (waitingScheduleTimeText && data.scheduledAtMs) {
        waitingScheduleTimeText.textContent = formatScheduledLocalTime(data.scheduledAtMs);
    }

    if (data.beforeStartTime) {
        updateScheduleCountdown();
        if (!countdownTimerId) {
            countdownTimerId = setInterval(updateScheduleCountdown, 1000);
        }
    } else {
        if (countdownTimerId) {
            clearInterval(countdownTimerId);
            countdownTimerId = null;
        }
        if (waitingCountdownEl) {
            waitingCountdownEl.textContent = 'Scheduled time reached';
        }
        if (waitingHeadingEl) {
            waitingHeadingEl.textContent = getWaitingRoomBrand('waitingRoomHeading', 'Waiting for host...');
        }
        if (waitingDescEl) {
            waitingDescEl.innerHTML = getWaitingRoomBrand(
                'waitingRoomDescription',
                "The meeting hasn't started yet.<br />You'll join automatically when the host opens the room."
            );
        }
    }
}

function checkRoom() {
    flashCheckingState();

    if (!roomId || roomId === 'join') return;

    axios
        .post('/isRoomActive', { roomId: roomId })
        .then(function (response) {
            const data = response.data || {};
            applyScheduleInfo(data);

            if (data.message === true) {
                roomActive = true;
                if (waitingAudio) {
                    waitingAudio.pause();
                    waitingAudio = null;
                }
                statusEl.textContent = getWaitingRoomBrand('waitingRoomReady', 'Room is ready! Joining...');
                statusEl.classList.add('ready');
                setTimeout(function () {
                    window.location.href = '/join/' + encodeURIComponent(roomId);
                }, 800);
            } else if (data.scheduled && data.beforeStartTime) {
                statusEl.textContent = 'Waiting for scheduled meeting time...';
                scheduleCheck();
            } else {
                statusEl.textContent = getWaitingRoomBrand(
                    'waitingRoomWaiting',
                    'Waiting for host to start the meeting...'
                );
                scheduleCheck();
            }
        })
        .catch(function () {
            statusEl.textContent = getWaitingRoomBrand(
                'waitingRoomWaiting',
                'Waiting for host to start the meeting...'
            );
            scheduleCheck();
        });
}

function scheduleCheck() {
    if (checkTimeoutId) {
        clearTimeout(checkTimeoutId);
        checkTimeoutId = null;
    }
    if (document.hidden) {
        document.addEventListener('visibilitychange', function onVisible() {
            if (!document.hidden) {
                document.removeEventListener('visibilitychange', onVisible);
                checkRoom();
            }
        });
    } else {
        checkTimeoutId = setTimeout(checkRoom, pollInterval);
    }
}

// Start polling after native translations are ready so status text is localized on first paint.
Promise.resolve(window.i18n && window.i18n.ready).then(checkRoom);

// Waiting room audio player
const audioPlayerEl = document.getElementById('waitingAudioPlayer');
const audioBtn = document.getElementById('waitingAudioBtn');
const audioIcon = document.getElementById('waitingAudioIcon');
const audioMuteBtn = document.getElementById('waitingAudioMute');
const audioMuteIcon = document.getElementById('waitingAudioMuteIcon');
const audioProgress = document.getElementById('waitingAudioProgress');

let waitingAudio = null;
let audioPlaying = false;

function initAudioPlayer() {
    const songUrl = getWaitingRoomBrand('waitingRoomSongUrl', '');
    if (!songUrl) return;

    audioPlayerEl.style.display = '';

    waitingAudio = new Audio(songUrl);
    waitingAudio.loop = true;
    waitingAudio.volume = 0.5;

    waitingAudio.addEventListener('timeupdate', function () {
        if (waitingAudio && waitingAudio.duration) {
            const pct = (waitingAudio.currentTime / waitingAudio.duration) * 100;
            audioProgress.style.width = pct + '%';
        }
    });

    audioBtn.onclick = function () {
        if (audioPlaying) {
            waitingAudio.pause();
            audioIcon.className = 'fa-solid fa-play';
            audioBtn.title = translateWaitingText('Play music');
        } else {
            waitingAudio.play().catch(function () {});
            audioIcon.className = 'fa-solid fa-pause';
            audioBtn.title = translateWaitingText('Pause music');
        }
        audioPlaying = !audioPlaying;
    };

    audioMuteBtn.onclick = function () {
        waitingAudio.muted = !waitingAudio.muted;
        audioMuteIcon.className = waitingAudio.muted ? 'fa-solid fa-volume-xmark' : 'fa-solid fa-volume-high';
        audioMuteBtn.title = translateWaitingText(waitingAudio.muted ? 'Unmute' : 'Mute');
    };
}

// Initialize audio player after brand is loaded
setTimeout(initAudioPlayer, 1000);
