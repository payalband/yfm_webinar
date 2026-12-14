'use strict';

document.addEventListener('DOMContentLoaded', () => {
    const form = document.getElementById('scheduleForm');
    const titleInput = document.getElementById('schedTitle');
    const dateTimeInput = document.getElementById('schedDateTime');
    const durationInput = document.getElementById('schedDuration');
    const hostNameInput = document.getElementById('schedHostName');
    const roomInput = document.getElementById('schedRoom');
    const descriptionInput = document.getElementById('schedDescription');
    const genRoomBtn = document.getElementById('schedGenRoom');
    const submitBtn = document.getElementById('schedSubmitBtn');
    const errorEl = document.getElementById('schedError');
    const tzTextEl = document.getElementById('schedTzText');

    const inviteEmptyEl = document.getElementById('schedInviteEmpty');
    const invitePanelEl = document.getElementById('schedInvitePanel');
    const inviteTitleText = document.getElementById('inviteTitleText');
    const inviteTimeText = document.getElementById('inviteTimeText');
    const shortUrlInput = document.getElementById('schedShortUrl');
    const inviteMsgInput = document.getElementById('schedInviteMessage');
    const copyShortUrlBtn = document.getElementById('copyShortUrlBtn');
    const copyInviteBtn = document.getElementById('copyInviteBtn');
    const shareNativeBtn = document.getElementById('shareNativeBtn');
    const shareEmailLink = document.getElementById('shareEmailLink');
    const shareWhatsAppLink = document.getElementById('shareWhatsAppLink');
    const hostStartLink = document.getElementById('hostStartLink');
    const inviteStatusToast = document.getElementById('inviteStatusToast');

    const schedListEl = document.getElementById('schedList');
    const schedEmptyListEl = document.getElementById('schedEmptyList');
    const refreshScheduleBtn = document.getElementById('refreshScheduleBtn');
    const logoutButton = document.getElementById('logoutButton');

    const userTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    if (tzTextEl) {
        tzTextEl.textContent = userTimeZone;
    }

    if (logoutButton) {
        fetch('/auth/status')
            .then((res) => (res.ok ? res.json() : null))
            .then((data) => {
                if (data && data.protected && data.authenticated) {
                    logoutButton.style.display = 'inline-flex';
                }
            })
            .catch(() => {});

        logoutButton.addEventListener('click', () => {
            window.sessionStorage.removeItem('peer_token');
        });
    }

    function toLocalDatetimeInputValue(date) {
        const pad = (n) => String(n).padStart(2, '0');
        return (
            date.getFullYear() +
            '-' +
            pad(date.getMonth() + 1) +
            '-' +
            pad(date.getDate()) +
            'T' +
            pad(date.getHours()) +
            ':' +
            pad(date.getMinutes())
        );
    }

    function setDefaultDateTime(minutesFromNow = 30) {
        const target = new Date(Date.now() + minutesFromNow * 60 * 1000);
        target.setSeconds(0, 0);
        if (dateTimeInput) {
            dateTimeInput.min = toLocalDatetimeInputValue(new Date());
            dateTimeInput.value = toLocalDatetimeInputValue(target);
        }
    }

    setDefaultDateTime(30);

    document.querySelectorAll('.sc-preset-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            const offsetMin = btn.getAttribute('data-offset-min');
            const tomorrowTime = btn.getAttribute('data-tomorrow');
            if (offsetMin) {
                setDefaultDateTime(Number(offsetMin));
            } else if (tomorrowTime) {
                const [h, m] = tomorrowTime.split(':').map(Number);
                const t = new Date();
                t.setDate(t.getDate() + 1);
                t.setHours(h, m, 0, 0);
                dateTimeInput.min = toLocalDatetimeInputValue(new Date());
                dateTimeInput.value = toLocalDatetimeInputValue(t);
            }
        });
    });

    function safeText(val) {
        const str = String(val ?? '').trim();
        return typeof window.filterXSS === 'function' ? window.filterXSS(str) : str;
    }

    function showError(msg) {
        if (!errorEl) return;
        if (!msg) {
            errorEl.hidden = true;
            errorEl.textContent = '';
            return;
        }
        errorEl.hidden = false;
        errorEl.textContent = msg;
    }

    let toastTimer = null;
    function showToast(msg) {
        if (!inviteStatusToast) return;
        inviteStatusToast.textContent = msg;
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => {
            inviteStatusToast.textContent = '';
        }, 3000);
    }

    async function copyToClipboard(text) {
        if (navigator.clipboard?.writeText && window.isSecureContext) {
            await navigator.clipboard.writeText(text);
            return;
        }
        const tmp = document.createElement('textarea');
        tmp.value = text;
        tmp.setAttribute('readonly', '');
        tmp.style.position = 'fixed';
        tmp.style.left = '-9999px';
        document.body.appendChild(tmp);
        tmp.select();
        document.execCommand('copy');
        document.body.removeChild(tmp);
    }

    function formatDisplayTime(isoOrMs) {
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
            }).format(new Date(isoOrMs));
        } catch {
            return String(isoOrMs);
        }
    }

    function buildHostStartUrl(url) {
        if (!url) return url;
        try {
            const parsed = new URL(url, window.location.origin);
            if (!parsed.searchParams.has('defaultName')) {
                parsed.searchParams.set('defaultName', 'Your Future Mantra');
            }
            return parsed.toString();
        } catch {
            const sep = url.includes('?') ? '&' : '?';
            return `${url}${sep}defaultName=${encodeURIComponent('Your Future Mantra')}`;
        }
    }

    function showInvitation(payload) {
        if (!payload || !payload.shortUrl) return;
        const meeting = payload.meeting || payload;
        const shortUrl = payload.shortUrl;
        const invitationMessage = payload.invitationMessage || '';
        const hostStartUrl = buildHostStartUrl(payload.hostStartUrl || shortUrl);

        inviteEmptyEl.hidden = true;
        invitePanelEl.hidden = false;

        inviteTitleText.textContent = meeting.title || meeting.roomId;
        inviteTimeText.textContent = formatDisplayTime(meeting.scheduledAtMs || meeting.scheduledAt);
        shortUrlInput.value = shortUrl;
        inviteMsgInput.value = invitationMessage;
        hostStartLink.href = hostStartUrl;

        const subject = encodeURIComponent(`Meeting Invitation: ${meeting.title || 'YFM Webinar'}`);
        const body = encodeURIComponent(invitationMessage);
        shareEmailLink.href = `mailto:?subject=${subject}&body=${body}`;
        shareWhatsAppLink.href = `https://wa.me/?text=${body}`;

        if (shareNativeBtn) {
            shareNativeBtn.hidden = typeof navigator.share !== 'function';
            shareNativeBtn.onclick = async () => {
                try {
                    await navigator.share({
                        title: meeting.title || 'YFM Webinar Meeting',
                        text: invitationMessage,
                        url: shortUrl,
                    });
                } catch {
                    // User cancelled share
                }
            };
        }
    }

    if (genRoomBtn && roomInput) {
        genRoomBtn.addEventListener('click', () => {
            const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
            let suffix = '';
            const bytes = new Uint8Array(6);
            crypto.getRandomValues(bytes);
            for (let i = 0; i < bytes.length; i++) {
                suffix += chars[bytes[i] % chars.length];
            }
            roomInput.value = `yfm-${suffix}`;
        });
    }

    if (copyShortUrlBtn) {
        copyShortUrlBtn.addEventListener('click', async () => {
            if (!shortUrlInput.value) return;
            await copyToClipboard(shortUrlInput.value);
            showToast('Short meeting link copied!');
        });
    }

    if (copyInviteBtn) {
        copyInviteBtn.addEventListener('click', async () => {
            if (!inviteMsgInput.value) return;
            await copyToClipboard(inviteMsgInput.value);
            showToast('Invitation message copied!');
        });
    }

    function formatCountdown(msRemaining) {
        if (msRemaining <= 0) return 'Live / Open';
        const totalSec = Math.floor(msRemaining / 1000);
        const days = Math.floor(totalSec / 86400);
        const hours = Math.floor((totalSec % 86400) / 3600);
        const mins = Math.floor((totalSec % 3600) / 60);
        if (days > 0) return `Starts in ${days}d ${hours}h`;
        if (hours > 0) return `Starts in ${hours}h ${mins}m`;
        return `Starts in ${Math.max(1, mins)}m`;
    }

    async function loadScheduledMeetings() {
        try {
            const res = await fetch('/api/schedule');
            if (res.status === 401) {
                window.location.href = '/login?redirect=' + encodeURIComponent('/schedule');
                return;
            }
            if (!res.ok) return;
            const data = await res.json();
            const meetings = Array.isArray(data.meetings) ? data.meetings : [];
            renderMeetingList(meetings, data.serverNowMs || Date.now());
        } catch {
            // Keep UI clean on transient errors
        }
    }

    function renderMeetingList(meetings, serverNowMs) {
        schedListEl.innerHTML = '';
        schedEmptyListEl.hidden = meetings.length > 0;

        for (const item of meetings) {
            const card = document.createElement('div');
            card.className = 'sc-meeting-item';

            const info = document.createElement('div');
            info.className = 'sc-meeting-info';

            const titleRow = document.createElement('div');
            titleRow.className = 'sc-meeting-title-row';

            const nameEl = document.createElement('span');
            nameEl.className = 'sc-meeting-name';
            nameEl.textContent = item.title;

            const remaining = item.scheduledAtMs - serverNowMs;
            const badge = document.createElement('span');
            badge.className = `sc-pill ${remaining > 0 ? 'sc-pill-locked' : 'sc-pill-live'}`;
            badge.textContent = remaining > 0 ? formatCountdown(remaining) : 'Open to join';

            titleRow.appendChild(nameEl);
            titleRow.appendChild(badge);

            const sub = document.createElement('div');
            sub.className = 'sc-meeting-sub';

            const timeSpan = document.createElement('span');
            timeSpan.textContent = formatDisplayTime(item.scheduledAtMs);

            const linkSpan = document.createElement('span');
            linkSpan.textContent = item.shortUrl;

            sub.appendChild(timeSpan);
            sub.appendChild(linkSpan);

            info.appendChild(titleRow);
            info.appendChild(sub);

            const actions = document.createElement('div');
            actions.className = 'sc-meeting-actions';

            const viewBtn = document.createElement('button');
            viewBtn.type = 'button';
            viewBtn.className = 'sc-btn-secondary';
            viewBtn.textContent = 'View Invite';
            viewBtn.addEventListener('click', () => {
                showInvitation(item);
                invitePanelEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            });

            const copyBtn = document.createElement('button');
            copyBtn.type = 'button';
            copyBtn.className = 'sc-btn-secondary';
            copyBtn.textContent = 'Copy Invite';
            copyBtn.addEventListener('click', async () => {
                showInvitation(item);
                await copyToClipboard(item.invitationMessage);
                showToast('Invitation message copied!');
            });

            const joinLink = document.createElement('a');
            joinLink.className = 'sc-btn-secondary';
            joinLink.href = buildHostStartUrl(item.hostStartUrl || item.shortUrl);
            joinLink.textContent = 'Start';

            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'sc-btn-danger';
            delBtn.textContent = 'Delete';
            delBtn.addEventListener('click', async () => {
                const res = await fetch(`/api/schedule/${encodeURIComponent(item.id)}/delete`, {
                    method: 'POST',
                });
                if (res.ok) {
                    loadScheduledMeetings();
                }
            });

            actions.appendChild(viewBtn);
            actions.appendChild(copyBtn);
            actions.appendChild(joinLink);
            actions.appendChild(delBtn);

            card.appendChild(info);
            card.appendChild(actions);
            schedListEl.appendChild(card);
        }
    }

    if (refreshScheduleBtn) {
        refreshScheduleBtn.addEventListener('click', loadScheduledMeetings);
    }

    if (form) {
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            showError('');

            const title = safeText(titleInput.value);
            const rawDateTime = dateTimeInput.value;
            if (!title) {
                showError('Please enter a meeting title.');
                return;
            }
            if (!rawDateTime) {
                showError('Please choose the meeting date and time.');
                return;
            }

            const parsedDate = new Date(rawDateTime);
            if (Number.isNaN(parsedDate.getTime())) {
                showError('Invalid date and time selected.');
                return;
            }

            submitBtn.disabled = true;
            try {
                const res = await fetch('/api/schedule', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        title,
                        scheduledAt: parsedDate.toISOString(),
                        durationMinutes: durationInput.value ? Number(durationInput.value) : null,
                        hostName: safeText(hostNameInput.value),
                        roomId: safeText(roomInput.value),
                        description: safeText(descriptionInput.value),
                        timezone: userTimeZone,
                    }),
                });

                if (res.status === 401) {
                    window.location.href = '/login?redirect=' + encodeURIComponent('/schedule');
                    return;
                }

                const data = await res.json().catch(() => ({}));
                if (!res.ok) {
                    showError(data.error || 'Could not schedule meeting.');
                    return;
                }

                showInvitation(data);
                showToast('Meeting scheduled! Invitation is ready to copy.');
                roomInput.value = '';
                await loadScheduledMeetings();
            } catch {
                showError('Network error while scheduling meeting.');
            } finally {
                submitBtn.disabled = false;
            }
        });
    }

    loadScheduledMeetings();
});
