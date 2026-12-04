'use strict';

const credentialsForm = document.getElementById('loginCredentialsForm');
const usernameInput = document.getElementById('username');
const passwordInput = document.getElementById('password');
const togglePassword = document.getElementById('togglePassword');
const loginBtn = document.getElementById('loginButton');

if (usernameInput) {
    usernameInput.focus();
}

if (credentialsForm) {
    credentialsForm.addEventListener('submit', (e) => {
        e.preventDefault();
        login();
    });
} else if (loginBtn) {
    loginBtn.onclick = (e) => {
        e.preventDefault();
        login();
    };
}

if (togglePassword && passwordInput) {
    const toggleVisibility = () => {
        const isPassword = passwordInput.type === 'password';
        passwordInput.type = isPassword ? 'text' : 'password';
        togglePassword.classList.toggle('fa-eye', !isPassword);
        togglePassword.classList.toggle('fa-eye-slash', isPassword);
    };
    togglePassword.onclick = toggleVisibility;
    togglePassword.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggleVisibility();
        }
    };
}

function getSafeRedirectUrl(rawTarget) {
    if (typeof rawTarget === 'string' && /^\/(?!\/|\\)/.test(rawTarget)) {
        return rawTarget;
    }
    return '/';
}

function login() {
    const username = filterXSS(usernameInput ? usernameInput.value.trim() : '');
    const password = filterXSS(passwordInput ? passwordInput.value : '');

    const qs = new URLSearchParams(window.location.search);
    const room = filterXSS(qs.get('room'));
    const redirectParam = qs.get('redirect');

    const pathParts = window.location.pathname.split('/').filter(Boolean);
    const roomPath = pathParts[pathParts.length - 1];

    if (!username && !password) {
        highlightEmpty(usernameInput);
        highlightEmpty(passwordInput);
        showLoginError('Username and Password required');
        return;
    }
    if (!username) {
        highlightEmpty(usernameInput);
        showLoginError('Username required');
        return;
    }
    if (!password) {
        highlightEmpty(passwordInput);
        showLoginError('Password required');
        return;
    }

    hideLoginError();
    if (loginBtn) loginBtn.disabled = true;

    axios
        .post('/login', {
            username: username,
            password: password,
        })
        .then(function (response) {
            const token = response.data && response.data.message;
            if (token) {
                window.sessionStorage.peer_token = token;
            }

            if (room) {
                window.location.href = '/join/' + window.location.search;
                return;
            }
            if (roomPath && roomPath !== 'login') {
                window.location.href = '/join/' + encodeURIComponent(roomPath);
                return;
            }

            window.location.href = getSafeRedirectUrl(redirectParam);
        })
        .catch(function (error) {
            if (loginBtn) loginBtn.disabled = false;
            const status = error.response ? error.response.status : 0;
            const serverMsg = error.response && error.response.data ? error.response.data.message : '';
            if (status === 429 && serverMsg) {
                showLoginError(serverMsg);
            } else {
                showLoginError('Invalid username or password. Please try again.');
            }
        });
}

function highlightEmpty(input) {
    if (!input) return;
    input.classList.add('input-error');
    input.addEventListener(
        'input',
        function () {
            input.classList.remove('input-error');
            hideLoginError();
        },
        { once: true }
    );
    document.addEventListener(
        'mousedown',
        function (e) {
            if (e.target !== input) {
                input.classList.remove('input-error');
            }
        },
        { once: true }
    );
}

function showLoginError(msg) {
    let el = document.getElementById('loginError');
    if (!el) {
        el = document.createElement('p');
        el.id = 'loginError';
        el.className = 'login-error';
        if (loginBtn) loginBtn.parentNode.insertBefore(el, loginBtn);
    }
    el.textContent = translateLoginText(msg);
    el.style.display = 'block';
}

// Translate a UI string via the native i18n layer when active (falls back to English).
function translateLoginText(text) {
    try {
        return window.i18n && typeof window.i18n.t === 'function' ? window.i18n.t(text, 'labels') : text;
    } catch (e) {
        return text;
    }
}

function hideLoginError() {
    const el = document.getElementById('loginError');
    if (el) el.style.display = 'none';
}
