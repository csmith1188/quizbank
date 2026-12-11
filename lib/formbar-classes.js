const { get, all, run } = require('./db');
const { getFormbarApiBase, formbarAxios } = require('./formbar-http');
const { findOrCreateLocalUser } = require('./formbar-auth');

const API_KEY = process.env.API_KEY;

function serverApiKey() {
    const key = String(API_KEY || '').trim();
    if (!key || key === 'your_api_key' || key === 'change-me') return null;
    return key;
}

async function fetchFormbarUser(formbarId) {
    const base = getFormbarApiBase();
    const apiKey = serverApiKey();
    if (!base || !apiKey || !formbarId) return null;
    try {
        const res = await formbarAxios(
            { method: 'GET', url: `/user/${formbarId}` },
            { apiKey }
        );
        const payload = res.data;
        const user = payload && (payload.user || (payload.data && payload.data.user) || payload.data || payload);
        if (!user || typeof user !== 'object') return null;
        const id = user.id ?? user.userId ?? user._id ?? formbarId;
        const username = user.displayName || user.username || user.name || `user_${id}`;
        return { id: Number(id), username: String(username) };
    } catch (err) {
        console.error('Error fetching user from Formbar:', err.message);
        return null;
    }
}

async function fetchActiveClassForUser(formbarId) {
    const base = getFormbarApiBase();
    const apiKey = serverApiKey();
    if (!base || !apiKey || !formbarId) return null;
    try {
        const res = await formbarAxios(
            { method: 'GET', url: `/user/${formbarId}/class` },
            { apiKey }
        );
        const payload = res.data;
        if (!payload) return null;
        const cls =
            (payload.data && (payload.data.class || payload.data.classroom || payload.data)) ||
            payload.class ||
            payload.classroom ||
            payload;
        if (typeof cls === 'number' && Number.isFinite(cls) && cls > 0) return cls;
        if (!cls || typeof cls !== 'object') return null;
        const rawId = cls.id ?? cls.classId ?? cls.activeClass;
        const n = parseInt(rawId, 10);
        return Number.isFinite(n) && n > 0 ? n : null;
    } catch (err) {
        // 404 or no active class is expected when a student is not currently in a class
        if (err.status === 404 || (err.response && err.response.status === 404)) return null;
        console.error('Error fetching active class from Formbar:', err.message);
        return null;
    }
}

async function fetchClassesForUserWithStatus(formbarId) {
    const base = getFormbarApiBase();
    const apiKey = serverApiKey();
    if (!base || !apiKey || !formbarId) return { ok: false, classes: [] };
    try {
        const normalizeClassArray = (payload) => {
            if (Array.isArray(payload)) return payload;
            if (!payload || typeof payload !== 'object') return null;
            const candidates = [
                payload.classes,
                payload.classrooms,
                payload.data
            ];
            for (const candidate of candidates) {
                if (Array.isArray(candidate)) return candidate;
            }
            return null;
        };

        // Primary endpoint: all classes the user belongs to (owner or student).
        const allClassesRes = await formbarAxios(
            { method: 'GET', url: `/user/${formbarId}/classes` },
            { apiKey }
        );
        const allClasses = normalizeClassArray(allClassesRes.data);
        if (allClasses === null) {
            return { ok: false, classes: [] };
        }

        const result = [];

        allClasses.forEach(c => {
            if (!c || c.id == null) return;
            const exists = result.some(existing => existing.id === c.id);
            if (!exists) {
                const isTeacher = c.isOwner === true || Number(c.owner) === Number(formbarId) || Number(c.permissions) >= 4;
                result.push({
                    id: c.id,
                    name: c.className || c.name || 'Class',
                    role: isTeacher ? 'teacher' : 'student'
                });
            }
        });

        return { ok: true, classes: result };
    } catch (err) {
        console.error('Error fetching classes from Formbar:', err.message);
        return { ok: false, classes: [] };
    }
}

async function fetchClassesForUser(formbarId) {
    const { classes } = await fetchClassesForUserWithStatus(formbarId);
    return classes;
}

async function syncClassesForUser(userId, formbarId) {
    if (!formbarId) return { classes: [], synced: false };
    const { ok, classes } = await fetchClassesForUserWithStatus(formbarId);
    if (!ok) {
        return { classes: [], synced: false };
    }

    const resultClasses = [];
    const syncedClassIds = [];

    for (const c of classes) {
        const formbarClassId = c.id;
        const name = String(c.name || c.className || 'Class').trim() || 'Class';
        let row = await get('SELECT id, name FROM classes WHERE formbar_class_id = ?', [formbarClassId]);
        if (!row) {
            await run('INSERT INTO classes (formbar_class_id, name) VALUES (?, ?)', [formbarClassId, name]);
            row = await get('SELECT id, name FROM classes WHERE formbar_class_id = ?', [formbarClassId]);
        } else if (row.name !== name) {
            await run('UPDATE classes SET name = ? WHERE id = ?', [name, row.id]);
            row.name = name;
        }
        if (!row) continue;

        const memberRole = c.role || (c.isTeacher ? 'teacher' : 'student') || 'student';
        await run(
            `INSERT INTO class_members (class_id, user_id, role, is_active)
             VALUES (?, ?, ?, 1)
             ON CONFLICT(class_id, user_id) DO UPDATE SET role = excluded.role, is_active = 1`,
            [row.id, userId, memberRole]
        );

        syncedClassIds.push(row.id);
        resultClasses.push({ id: row.id, name: row.name, formbar_class_id: formbarClassId, role: memberRole });
    }

    // Mark memberships no longer returned by Formbar as inactive (archived) instead of deleting,
    // so teachers retain archive access and class rosters preserve former students.
    if (syncedClassIds.length) {
        const placeholders = syncedClassIds.map(() => '?').join(',');
        await run(
            `UPDATE class_members
             SET is_active = 0
             WHERE user_id = ?
               AND class_id IN (SELECT id FROM classes)
               AND class_id NOT IN (${placeholders})`,
            [userId, ...syncedClassIds]
        );
    } else {
        await run(
            'UPDATE class_members SET is_active = 0 WHERE user_id = ? AND class_id IN (SELECT id FROM classes)',
            [userId]
        );
    }

    return { classes: resultClasses, synced: true };
}

function normalizeStudentEntries(payload) {
    const extractFromCollection = (col) => {
        if (Array.isArray(col)) {
            return col.map(item => ({ item, fallbackKey: null }));
        }
        if (col && typeof col === 'object') {
            return Object.entries(col).map(([key, item]) => ({ item, fallbackKey: key }));
        }
        return null;
    };

    if (Array.isArray(payload)) {
        return extractFromCollection(payload);
    }
    if (!payload || typeof payload !== 'object') {
        return null;
    }

    // Formbar RC: { success, data: { students, pagination } }
    const candidates = [
        payload.students,
        payload.users,
        payload.data && payload.data.students,
        payload.data && payload.data.users,
        // Only treat payload.data as a student map when it is not a paginated envelope.
        payload.data &&
            !payload.data.students &&
            !payload.data.users &&
            !payload.data.pagination
            ? payload.data
            : null
    ];

    for (const candidate of candidates) {
        if (candidate === undefined || candidate === null) continue;
        const entries = extractFromCollection(candidate);
        if (entries !== null) return entries;
    }

    return null;
}

function parseStudentsFromEntries(entries) {
    const students = [];
    const seen = new Set();
    for (const { item, fallbackKey } of entries) {
        if (item == null) continue;
        let rawId = null;
        let username = null;
        if (typeof item === 'number' || typeof item === 'string') {
            rawId = item;
        } else if (typeof item === 'object') {
            rawId = item.id ?? item.studentId ?? item.userId ?? item._id ?? fallbackKey;
            username = item.displayName || item.username || item.name || null;
        }
        const id = Number(rawId);
        if (!Number.isFinite(id) || id <= 0 || seen.has(id)) continue;
        seen.add(id);
        students.push({ id, username: username ? String(username) : null });
    }
    return students;
}

function readStudentsPagination(payload) {
    const pagination =
        (payload && payload.data && payload.data.pagination) ||
        (payload && payload.pagination) ||
        null;
    if (!pagination || typeof pagination !== 'object') {
        return { hasMore: false };
    }
    return {
        hasMore: pagination.hasMore === true,
        total: Number(pagination.total),
        limit: Number(pagination.limit),
        offset: Number(pagination.offset)
    };
}

/**
 * Build auth attempts for Formbar roster reads.
 * Prefer the teacher's Bearer token alone — Formbar authenticates via `api` header
 * first when both are present, and the server API_KEY user often lacks class manage rights.
 */
function buildRosterAuthAttempts(options = {}) {
    const attempts = [];
    const bearerToken = options.bearerToken ? String(options.bearerToken).trim() : '';
    if (bearerToken) attempts.push({ bearerToken });

    const apiKey = options.apiKey ? String(options.apiKey).trim() : serverApiKey();
    if (apiKey) attempts.push({ apiKey });

    return attempts;
}

async function fetchClassStudentsPage(formbarClassId, auth, limit, offset) {
    const res = await formbarAxios(
        {
            method: 'GET',
            url: `/class/${formbarClassId}/students`,
            params: { limit, offset }
        },
        auth
    );
    const entries = normalizeStudentEntries(res.data);
    if (entries === null) {
        const err = new Error('Unexpected Formbar students response shape');
        err.code = 'FORMBAR_STUDENTS_SHAPE';
        err.payload = res.data;
        throw err;
    }
    return {
        students: parseStudentsFromEntries(entries),
        pagination: readStudentsPagination(res.data)
    };
}

async function fetchClassStudentsWithAuth(formbarClassId, auth) {
    const limit = 100;
    const students = [];
    const seen = new Set();
    let offset = 0;

    for (let page = 0; page < 50; page += 1) {
        const { students: pageStudents, pagination } = await fetchClassStudentsPage(
            formbarClassId,
            auth,
            limit,
            offset
        );

        for (const st of pageStudents) {
            if (seen.has(st.id)) continue;
            seen.add(st.id);
            students.push(st);
        }

        if (!pagination.hasMore) break;
        offset += limit;
    }

    return { ok: true, notFound: false, students, error: null };
}

/**
 * Fetch enrolled Formbar class students (paginated).
 * @param {string|number} formbarClassId
 * @param {{ bearerToken?: string, apiKey?: string }} [options]
 */
async function fetchClassStudents(formbarClassId, options = {}) {
    const base = getFormbarApiBase();
    if (!base || !formbarClassId) {
        return {
            ok: false,
            notFound: false,
            students: [],
            error: 'Formbar API is not configured'
        };
    }

    const attempts = buildRosterAuthAttempts(options);
    if (!attempts.length) {
        return {
            ok: false,
            notFound: false,
            students: [],
            error: 'No Formbar credentials available to load the class roster'
        };
    }

    let lastError = null;
    for (const auth of attempts) {
        try {
            return await fetchClassStudentsWithAuth(formbarClassId, auth);
        } catch (err) {
            const status = err.status || (err.response && err.response.status);
            if (status === 404) {
                return { ok: true, notFound: true, students: [], error: null };
            }
            lastError = err;
            // Try the next credential on auth/permission failures.
            if (status === 401 || status === 403) {
                console.warn(
                    '[FormbarClasses] Roster auth failed for class',
                    formbarClassId,
                    'status=',
                    status,
                    auth.bearerToken ? '(bearer)' : '(api key)'
                );
                continue;
            }
            console.error('Error fetching class students from Formbar:', err.message);
            return {
                ok: false,
                notFound: false,
                students: [],
                error: err.message || 'Unable to fetch class students from Formbar'
            };
        }
    }

    const status = lastError && (lastError.status || (lastError.response && lastError.response.status));
    const error =
        status === 403
            ? 'Formbar denied roster access. Re-login to QuizBank, or use an API_KEY for a teacher/manager of this class.'
            : status === 401
              ? 'Formbar login expired. Log out and log back into QuizBank, then reopen Manage.'
              : (lastError && lastError.message) || 'Unable to fetch class students from Formbar';

    return { ok: false, notFound: false, students: [], error };
}

/**
 * Sync Formbar roster into local class_members (add new, soft-archive removed).
 * @param {number} classId
 * @param {string|number} formbarClassId
 * @param {{ bearerToken?: string, apiKey?: string }} [options]
 */
async function syncClassStudents(classId, formbarClassId, options = {}) {
    if (!classId || !formbarClassId) {
        return { synced: false, classExists: true, error: 'Missing class id' };
    }
    const res = await fetchClassStudents(formbarClassId, options);
    if (!res.ok) {
        return { synced: false, classExists: true, error: res.error || 'Roster sync failed' };
    }

    if (res.notFound) {
        await run(
            "UPDATE class_members SET is_active = 0 WHERE class_id = ? AND role = 'student'",
            [classId]
        );
        return { synced: true, classExists: false, error: null };
    }

    const activeFormbarIds = new Set();

    // Upsert every Formbar roster student into local users + class_members.
    for (const st of res.students) {
        const formbarId = Number(st.id);
        if (!Number.isFinite(formbarId) || formbarId <= 0) continue;
        activeFormbarIds.add(formbarId);

        const displayName = st.username || `formbar_${formbarId}`;
        const localUser = await findOrCreateLocalUser(formbarId, displayName);
        if (!localUser) continue;

        // Keep teacher memberships intact (one role per class/user).
        const existing = await get(
            'SELECT role FROM class_members WHERE class_id = ? AND user_id = ?',
            [classId, localUser.id]
        );
        if (existing && existing.role === 'teacher') continue;

        await run(
            `INSERT INTO class_members (class_id, user_id, role, is_active)
             VALUES (?, ?, 'student', 1)
             ON CONFLICT(class_id, user_id) DO UPDATE SET role = 'student', is_active = 1`,
            [classId, localUser.id]
        );
    }

    // Soft-archive local students no longer returned by Formbar.
    const localStudents = await all(
        `SELECT cm.user_id, cm.is_active, u.formbar_id
         FROM class_members cm
         JOIN users u ON u.id = cm.user_id
         WHERE cm.class_id = ? AND cm.role = 'student'`,
        [classId]
    );

    for (const st of localStudents) {
        const isInClass = st.formbar_id != null && activeFormbarIds.has(Number(st.formbar_id));
        const desiredActive = isInClass ? 1 : 0;
        if (Number(st.is_active) !== desiredActive) {
            await run(
                "UPDATE class_members SET is_active = ? WHERE class_id = ? AND user_id = ? AND role = 'student'",
                [desiredActive, classId, st.user_id]
            );
        }
    }

    return { synced: true, classExists: true, error: null };
}

module.exports = {
    fetchClassesForUser,
    fetchActiveClassForUser,
    fetchFormbarUser,
    fetchClassStudents,
    syncClassesForUser,
    syncClassStudents,
    getFormbarApiBase
};
