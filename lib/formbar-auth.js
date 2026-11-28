const { get, run } = require('./db');

function getFormbarApiBase() {
    const authUrl = process.env.AUTH_URL;
    if (!authUrl) return null;
    const base = String(authUrl).replace(/\/+$/, '').replace(/\/oauth$/i, '');
    return base.endsWith('/api') ? base : `${base}/api`;
}

function getApiKey(req) {
    const apiHeader = req.headers && (req.headers.api || req.headers['x-api-key']);
    if (apiHeader) return String(apiHeader).trim();

    const authorization = req.headers && req.headers.authorization;
    if (typeof authorization === 'string' && /^Bearer\s+/i.test(authorization)) {
        return authorization.replace(/^Bearer\s+/i, '').trim();
    }

    return req.query && req.query.api_key ? String(req.query.api_key).trim() : '';
}

function hasBearerHeader(req) {
    const authorization = req.headers && req.headers.authorization;
    return typeof authorization === 'string' && /^Bearer\s+/i.test(authorization);
}

async function fetchFormbarMe(base, credential, preferBearer) {
    const headers = preferBearer
        ? { Authorization: `Bearer ${credential}`, API: credential, Accept: 'application/json' }
        : { API: credential, Accept: 'application/json' };

    let response = await fetch(`${base}/me`, { headers });
    if (response.status === 404) {
        response = await fetch(`${base}/user/me`, { headers });
    }
    return response;
}

async function findOrCreateLocalUser(formbarId, displayName) {
    let localUser = await get('SELECT id, username, formbar_id FROM users WHERE formbar_id = ?', [formbarId]);
    if (localUser) return localUser;

    const candidateName = displayName ? String(displayName).trim() : `formbar_${formbarId}`;
    const byUsername = await get('SELECT id, username, formbar_id FROM users WHERE username = ?', [candidateName]);
    if (byUsername && byUsername.formbar_id == null) {
        await run('UPDATE users SET formbar_id = ? WHERE id = ?', [formbarId, byUsername.id]);
        return { ...byUsername, formbar_id: formbarId };
    }

    const uniqueName = byUsername ? `${candidateName}_${formbarId}` : candidateName;
    await run('INSERT INTO users (username, formbar_id) VALUES (?, ?)', [uniqueName, formbarId]);
    return await get('SELECT id, username, formbar_id FROM users WHERE formbar_id = ?', [formbarId]);
}

async function authenticateFormbarApiKey(apiKey, options = {}) {
    const base = getFormbarApiBase();
    if (!base || !apiKey) return null;

    const response = await fetchFormbarMe(base, apiKey, !!options.preferBearer);
    if (!response.ok) return null;

    const payload = await response.json();
    const user = payload && (payload.user || (payload.data && payload.data.user) || payload.data || payload);
    const formbarId = user && (user.id ?? user.userId ?? user._id);
    if (formbarId == null) return null;
    const permissions = user && user.permissions != null
        ? user.permissions
        : (payload && payload.permissions != null ? payload.permissions : null);
    const displayName = user && (user.displayName || user.username || user.name);

    const localUser = await findOrCreateLocalUser(formbarId, displayName);
    return localUser ? { ...localUser, formbarId, permissions } : null;
}

async function apiAuthentication(req, res, next) {
    const apiKey = getApiKey(req);
    if (!apiKey) return next();

    try {
        const user = await authenticateFormbarApiKey(apiKey, { preferBearer: hasBearerHeader(req) });
        if (!user) return res.status(401).json({ error: 'Invalid Formbar API key' });
        req.apiUser = user;
        req.apiKey = apiKey;
        next();
    } catch (err) {
        console.error('Error authenticating Formbar API key:', err.message);
        res.status(502).json({ error: 'Unable to authenticate with Formbar' });
    }
}

function getAuthenticatedUserId(req) {
    return (req.apiUser && req.apiUser.id) || (req.session && req.session.userId) || null;
}

module.exports = { apiAuthentication, getAuthenticatedUserId, getApiKey, findOrCreateLocalUser };