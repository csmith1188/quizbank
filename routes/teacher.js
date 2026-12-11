const express = require('express');
const { get, all, run } = require('../lib/db');
const ExcelJS = require('exceljs');
const fs = require('fs');
const path = require('path');
const { syncClassesForUser, syncClassStudents } = require('../lib/formbar-classes');
const { createPollFromQuestionForUser } = require('../lib/formbar-polls');
const {
    getOrCreateActiveAttempt,
    getAttemptQuestions,
    gradeAttempt,
    getBreakdown,
    getCoachContext
} = require('../lib/quiz-attempts');
const { getImprovementPlan } = require('../lib/ai-coach');
const multer = require('multer');
const { createRateLimiter } = require('../lib/rate-limit');
const config = require('../lib/config');
const { getQuestionTime, normalizeQuestionTime } = require('../lib/question-time-limit');
const { stripQuestionMarkdown } = require('../lib/markdown');
const { isAllowedFilename, extractTextFromBuffer, countWords } = require('../lib/prompt-file-text');
const {
    ensureUploadDir,
    hashBuffer,
    writeUploadedFile,
    validateComboLimits,
    upsertGenerationPrompt,
    touchPrompt,
    buildAdditionalContext,
    normalizePromptText,
    formatBytes
} = require('../lib/prompt-context');
const { improvePromptText } = require('../lib/prompt-improver');

const router = express.Router();

function isTeacher(req) {
    const token = req.session && req.session.token ? req.session.token : {};
    const perms = typeof token.permissions === 'number' ? token.permissions : null;
    return perms != null && perms >= 4;
}

async function resolveUserFromParam(studentParam) {
    const value = String(studentParam || '').trim();
    if (!/^\d+$/.test(value)) return null;
    const id = Number(value);
    return (await get('SELECT id, username, formbar_id FROM users WHERE formbar_id = ?', [id])) ||
        (await get('SELECT id, username, formbar_id FROM users WHERE id = ?', [id]));
}

function requireTeacher(req, res, next) {
    if (!isTeacher(req)) {
        return res.redirect('/classes');
    }
    next();
}

async function requireCourseOwner(req, res, next) {
    const courseId = parseInt(req.params.courseId || req.params.id);
    if (!courseId) return res.redirect('/courses');
    const course = await get('SELECT id, owner_id, name, is_public FROM courses WHERE id = ?', [courseId]);
    if (!course) return res.redirect('/courses');
    const userId = req.session.userId;
    const importUser = await get('SELECT id FROM users WHERE username = ?', ['import-user']);
    const isImportCourse = importUser && course.owner_id === importUser.id;
    if (!userId) return res.redirect('/courses');
    if (parseInt(userId) !== course.owner_id) {
        if (isImportCourse) {
            await run('UPDATE courses SET owner_id = ? WHERE id = ?', [userId, courseId]);
            req.course = { ...course, owner_id: parseInt(userId) };
        } else return res.redirect('/courses');
    } else req.course = course;
    req.courseId = courseId;
    next();
}

function requireLogin(req, res, next) {
    if (!req.session || !req.session.userId) {
        return res.redirect('/login');
    }
    next();
}

// All /courses routes are teacher-only (except explicit student routes added later)
router.use('/courses', (req, res, next) => {
    // Allow student mastery/progress/overall routes to pass through; they do their own checks
    if (req.method === 'GET' && /^\/\d+\/mastery$/.test(req.path)) return next();
    if (req.method === 'GET' && /^\/\d+\/mastery\/coach$/.test(req.path)) return next();
    if (req.method === 'POST' && /^\/\d+\/progress-test/.test(req.path)) return next();
    if (req.method === 'POST' && /^\/\d+\/overall-test/.test(req.path)) return next();
    return requireTeacher(req, res, next);
});

router.get('/courses', requireTeacher, async (req, res) => {
    const userId = req.session.userId;
    let courses = await all('SELECT id, name, is_public, sort_order, created_at FROM courses WHERE owner_id = ? ORDER BY sort_order, id', [userId]);
    if (courses.length === 0) {
        const importUser = await get('SELECT id FROM users WHERE username = ?', ['import-user']);
        if (importUser) {
            courses = await all('SELECT id, name, is_public, sort_order, created_at FROM courses WHERE owner_id = ? ORDER BY sort_order, id', [importUser.id]);
        }
    }
    if (courses.length > 0) {
        const courseIds = courses.map(c => c.id);
        const placeholders = courseIds.map(() => '?').join(',');
        const [taskCounts, unitCounts, vocabCounts, quizCounts, goodQuestionCounts] = await Promise.all([
            all('SELECT course_id, COUNT(*) as c FROM tasks WHERE course_id IN (' + placeholders + ') GROUP BY course_id', courseIds),
            all('SELECT course_id, COUNT(*) as c FROM units WHERE course_id IN (' + placeholders + ') GROUP BY course_id', courseIds),
            all('SELECT course_id, COUNT(*) as c FROM vocab_terms WHERE course_id IN (' + placeholders + ') GROUP BY course_id', courseIds),
            all('SELECT course_id, COUNT(*) as c FROM quizzes WHERE course_id IN (' + placeholders + ') GROUP BY course_id', courseIds),
            all(
                "SELECT t.course_id, COUNT(*) as c FROM questions q JOIN tasks t ON q.task_id = t.id WHERE t.course_id IN (" + placeholders + ") AND COALESCE(q.quality, '') != 'bad' GROUP BY t.course_id",
                courseIds
            )
        ]);
        const byCourse = (rows, key) => {
            const o = {};
            (rows || []).forEach(r => { o[r[key]] = r.c; });
            return o;
        };
        const taskBy = byCourse(taskCounts, 'course_id');
        const unitBy = byCourse(unitCounts, 'course_id');
        const vocabBy = byCourse(vocabCounts, 'course_id');
        const quizBy = byCourse(quizCounts, 'course_id');
        const goodBy = byCourse(goodQuestionCounts, 'course_id');
        courses = courses.map(c => ({
            ...c,
            taskCount: taskBy[c.id] || 0,
            unitCount: unitBy[c.id] || 0,
            vocabCount: vocabBy[c.id] || 0,
            quizCount: quizBy[c.id] || 0,
            goodQuestionCount: goodBy[c.id] || 0
        }));
    }
    res.render('teacher/courses', { user: req.session.user, courses });
});

// Download a pre-populated Excel template for a specific course
router.get('/courses/:courseId/export-template', requireCourseOwner, async (req, res) => {
    const templatePath = path.join(__dirname, '..', 'public', 'upload_template.xlsx');

    function normalizeKey(s) {
        return (s || '')
            .toString()
            .trim()
            .toLowerCase()
            .replace(/\s+/g, ' ');
    }

    function findColumn(headerRow, aliases) {
        if (!headerRow) return null;
        const want = aliases.map(normalizeKey);
        let col = null;
        headerRow.eachCell((cell, colNumber) => {
            const v = (cell.value || '').toString();
            if (want.includes(normalizeKey(v)) && col == null) {
                col = colNumber;
            }
        });
        return col;
    }

    const workbook = new ExcelJS.Workbook();
    try {
        await workbook.xlsx.readFile(templatePath);
    } catch (err) {
        console.error('Export template read error:', err);
        return res.status(500).send('Template file is missing or unreadable.');
    }

    const sheet1 = workbook.worksheets[0] || null;
    const sheet2 = workbook.worksheets[1] || null;
    const sheet3 = workbook.worksheets[2] || null;

    function clearDataRows(ws) {
        if (!ws) return;
        if (ws.rowCount > 1) {
            ws.spliceRows(2, ws.rowCount - 1);
        }
    }

    clearDataRows(sheet1);
    clearDataRows(sheet2);
    clearDataRows(sheet3);

    const courseId = req.courseId;

    try {
        // Sheet 1: Units / Tasks
        if (sheet1) {
            const headerRow = sheet1.getRow(1);
            const colUnitId = findColumn(headerRow, ['unit id']);
            const colUnitName = findColumn(headerRow, ['unit name']);
            const colTaskId = findColumn(headerRow, ['task id', 'task number']);
            const colTaskName = findColumn(headerRow, ['task name']);
            const colTaskDescription = findColumn(headerRow, ['task description']);
            const colTaskTarget = findColumn(headerRow, ['task target', 'target']);

            const rows = await all(
                `SELECT
                     ut.unit_id,
                     u.name AS unit_name,
                     u.sort_order AS unit_sort_order,
                     t.id AS task_id,
                     t.name AS task_name,
                     t.target AS task_target,
                     t.description AS task_description,
                     t.sort_order AS task_sort_order,
                     t.task_number
                 FROM tasks t
                 LEFT JOIN unit_tasks ut ON ut.task_id = t.id
                 LEFT JOIN units u ON ut.unit_id = u.id
                 WHERE t.course_id = ?
                 ORDER BY u.sort_order IS NULL, u.sort_order, u.id, t.sort_order, t.id`,
                [courseId]
            );

            const headerCount = headerRow.cellCount || 0;
            (rows || []).forEach(r => {
                const data = new Array(headerCount).fill('');

                // Unit ID = visible "Unit Number" (sort_order + 1)
                if (colUnitId) {
                    if (typeof r.unit_sort_order === 'number') {
                        data[colUnitId - 1] = r.unit_sort_order + 1;
                    } else {
                        data[colUnitId - 1] = '';
                    }
                }

                if (colUnitName) data[colUnitName - 1] = r.unit_name || '';

                // Task ID = stored Task Number when present, otherwise sort_order + 1
                if (colTaskId) {
                    if (typeof r.task_number === 'number' && r.task_number > 0) {
                        data[colTaskId - 1] = r.task_number;
                    } else if (typeof r.task_sort_order === 'number') {
                        data[colTaskId - 1] = r.task_sort_order + 1;
                    } else {
                        data[colTaskId - 1] = '';
                    }
                }

                if (colTaskName) data[colTaskName - 1] = r.task_name || '';

                if (colTaskDescription) {
                    data[colTaskDescription - 1] = r.task_description || '';
                }

                if (colTaskTarget) data[colTaskTarget - 1] = r.task_target || '';
                sheet1.addRow(data);
            });
        }

        // Sheet 2: Vocab
        if (sheet2) {
            const headerRow = sheet2.getRow(1);
            const colUnitId = findColumn(headerRow, ['unit id']);
            const colTerm = findColumn(headerRow, ['word', 'term', 'vocab word']);
            const colDefinition = findColumn(headerRow, ['definition', 'meaning']);

            // If a vocab term appears in multiple units, we assign the lowest unit sort_order.
            const vocabRows = await all(
                `SELECT
                     v.id,
                     v.term,
                     v.definition,
                     v.sort_order,
                     MIN(u.sort_order) AS unit_sort_order
                 FROM vocab_terms v
                 LEFT JOIN unit_vocab uv ON uv.vocab_term_id = v.id
                 LEFT JOIN units u ON u.id = uv.unit_id
                 WHERE v.course_id = ?
                 GROUP BY v.id, v.term, v.definition, v.sort_order
                 ORDER BY v.sort_order, v.id`,
                [courseId]
            );

            const headerCount = headerRow.cellCount || 0;
            (vocabRows || []).forEach(v => {
                const data = new Array(headerCount).fill('');

                if (colUnitId) {
                    if (typeof v.unit_sort_order === 'number') {
                        data[colUnitId - 1] = v.unit_sort_order + 1;
                    } else {
                        data[colUnitId - 1] = '';
                    }
                }

                if (colTerm) data[colTerm - 1] = v.term || '';
                if (colDefinition) data[colDefinition - 1] = v.definition || '';
                sheet2.addRow(data);
            });
        }

        // Sheet 3: Questions by Task ID
        if (sheet3) {
            const headerRow = sheet3.getRow(1);
            const colTaskId = findColumn(headerRow, ['task id', 'task number']);
            const colPrompt = findColumn(headerRow, ['question', 'prompt']);
            const colCorrectAnswer = findColumn(headerRow, ['correct answer']);
            const colCorrectIndex = findColumn(headerRow, ['correct index', 'correct option']);
            const colTime = findColumn(headerRow, ['time', 'time limit', 'time limit (sec)']);

            // Answer columns: Answer 1..6
            const answerCols = [];
            for (let i = 1; i <= 6; i++) {
                const col = findColumn(headerRow, [i === 1 ? 'answer 1' : 'answer ' + i]);
                answerCols.push(col);
            }

            const questionRows = await all(
                `SELECT q.id,
                        q.prompt,
                        q.correct_answer,
                        q.correct_index,
                        q.answers,
                        q.time,
                        q.task_id,
                        t.sort_order AS task_sort_order,
                        t.task_number
                 FROM questions q
                 JOIN tasks t ON q.task_id = t.id
                 WHERE t.course_id = ?
                 ORDER BY q.id`,
                [courseId]
            );

            const headerCount = headerRow.cellCount || 0;
            (questionRows || []).forEach(q => {
                const answers = typeof q.answers === 'string'
                    ? (q.answers ? JSON.parse(q.answers) : [])
                    : (q.answers || []);
                const data = new Array(headerCount).fill('');

                // Task ID in the Questions sheet should match the user-visible Task Number.
                if (colTaskId) {
                    if (typeof q.task_number === 'number' && q.task_number > 0) {
                        data[colTaskId - 1] = q.task_number;
                    } else if (typeof q.task_sort_order === 'number') {
                        data[colTaskId - 1] = q.task_sort_order + 1;
                    } else {
                        data[colTaskId - 1] = '';
                    }
                }
                if (colPrompt) data[colPrompt - 1] = q.prompt || '';

                answers.forEach((ans, idx) => {
                    if (idx < answerCols.length && answerCols[idx]) {
                        data[answerCols[idx] - 1] = ans;
                    }
                });

                let correctIndex = typeof q.correct_index === 'number' ? q.correct_index : 0;
                if (!Number.isFinite(correctIndex) || correctIndex < 0) correctIndex = 0;
                const correctText =
                    (answers && answers[correctIndex] != null)
                        ? answers[correctIndex]
                        : (q.correct_answer || '');

                if (colCorrectAnswer) data[colCorrectAnswer - 1] = correctText;
                if (colCorrectIndex) {
                    // Export as 1-based index for readability
                    data[colCorrectIndex - 1] = (correctIndex + 1);
                }
                if (colTime) data[colTime - 1] = q.time || 30;

                sheet3.addRow(data);
            });
        }

        const safeName = (req.course && req.course.name ? req.course.name : 'course')
            .replace(/[^a-zA-Z0-9_-]/g, '_');
        const filename = 'course_' + courseId + '_template_' + safeName + '.xlsx';

        res.setHeader(
            'Content-Type',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        );
        res.setHeader(
            'Content-Disposition',
            'attachment; filename="' + filename + '"'
        );
        await workbook.xlsx.write(res);
        res.end();
    } catch (err) {
        console.error('Error building export template for course', courseId, err);
        if (!res.headersSent) {
            res.status(500).send('Failed to build export template for this course.');
        }
    }
});

// Simple in-memory import storage keyed by a random token
const importStore = new Map();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
const promptUpload = multer({
    storage: multer.memoryStorage(),
    // Busboy emits `limit` at exactly fileSize bytes, so add 1 to accept files at the cap.
    limits: { fileSize: config.promptFileMaxBytes + 1 }
});
const questionGenerateLimiter = createRateLimiter({
    windowMs: config.questionGenerateRateLimitWindowMs,
    max: config.questionGenerateRateLimitMax,
    message: 'Too many question generation requests, please wait a minute'
});

function normalizePromptFilesFromBody(files) {
    if (!Array.isArray(files)) return [];
    return files.map((f) => ({
        contentHash: String(f.contentHash || '').trim(),
        originalName: String(f.originalName || f.name || 'file').trim() || 'file',
        storedName: f.storedName ? String(f.storedName) : undefined,
        mimeType: f.mimeType || f.mime || null,
        byteSize: Number(f.byteSize) || 0,
        wordCount: Number(f.wordCount) || 0
    })).filter((f) => f.contentHash);
}

function generateImportToken() {
    return Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
}

router.get('/courses/:courseId/import', requireCourseOwner, (req, res) => {
    res.render('teacher/import-form', {
        user: req.session.user,
        course: req.course,
        error: null
    });
});

router.post('/courses/:courseId/import', requireCourseOwner, upload.single('file'), async (req, res) => {
    if (!req.file) {
        return res.render('teacher/import-form', {
            user: req.session.user,
            course: req.course,
            error: 'Please upload an .xlsx file using the provided template.'
        });
    }
    const filename = req.file.originalname || '';
    if (!/\.xlsx$/i.test(filename)) {
        return res.render('teacher/import-form', {
            user: req.session.user,
            course: req.course,
            error: 'Only .xlsx files generated from the template are supported right now.'
        });
    }

    let workbook;
    try {
        workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(req.file.buffer);
    } catch (err) {
        console.error('Import parse error:', err);
        return res.render('teacher/import-form', {
            user: req.session.user,
            course: req.course,
            error: 'Could not read this Excel file. Please make sure it matches the template.'
        });
    }

    const sheets = [];

    function collectRows(sheet) {
        if (!sheet) return { headers: [], rows: [] };
        const headerRow = sheet.getRow(1);
        const headers = [];
        headerRow.eachCell((cell, colNumber) => {
            const v = (cell.value || '').toString().trim();
            headers[colNumber - 1] = v;
        });
        const rows = [];
        sheet.eachRow((row, rowNumber) => {
            if (rowNumber === 1) return;
            const values = {};
            let nonEmpty = false;
            headers.forEach((h, idx) => {
                const cell = row.getCell(idx + 1);
                let v = cell.value;
                if (v && typeof v === 'object' && v.text) v = v.text;
                if (v == null) v = '';
                v = v.toString().trim();
                if (v !== '') nonEmpty = true;
                values[h || ('col' + (idx + 1))] = v;
            });
            if (nonEmpty) {
                rows.push({ rowNumber, values });
            }
        });
        return { headers, rows };
    }

    const sheet1 = workbook.worksheets[0];
    const sheet2 = workbook.worksheets[1];
    const sheet3 = workbook.worksheets[2];

    if (sheet1) {
        const data = collectRows(sheet1);
        if (data.rows.length) {
            sheets.push({
                index: 1,
                name: sheet1.name,
                type: 'structure',
                headers: data.headers,
                rows: data.rows
            });
        }
    }
    if (sheet2) {
        const data = collectRows(sheet2);
        if (data.rows.length) {
            sheets.push({
                index: 2,
                name: sheet2.name,
                type: 'vocab',
                headers: data.headers,
                rows: data.rows
            });
        }
    }
    if (sheet3) {
        const data = collectRows(sheet3);
        if (data.rows.length) {
            sheets.push({
                index: 3,
                name: sheet3.name,
                type: 'questions',
                headers: data.headers,
                rows: data.rows
            });
        }
    }

    if (!sheets.length) {
        return res.render('teacher/import-form', {
            user: req.session.user,
            course: req.course,
            error: 'No data rows were found in any sheet. Please add data before uploading.'
        });
    }

    const token = generateImportToken();
    importStore.set(token, {
        courseId: req.courseId,
        uploadedAt: Date.now(),
        sheets
    });

    res.render('teacher/import-review', {
        user: req.session.user,
        course: req.course,
        token,
        sheets
    });
});

router.post('/courses/:courseId/import/confirm', requireCourseOwner, async (req, res) => {
    const token = (req.body && req.body.token) || '';
    const includeStructure = !!(req.body && req.body.include_structure);
    const includeVocab = !!(req.body && req.body.include_vocab);
    const includeQuestions = !!(req.body && req.body.include_questions);

    const stored = importStore.get(token);
    if (!stored || stored.courseId !== req.courseId) {
        return res.render('teacher/import-form', {
            user: req.session.user,
            course: req.course,
            error: 'Import session expired. Please upload the template again.'
        });
    }

    // Clean up the token once used
    importStore.delete(token);

    const results = [];
    const taskKeyToTaskId = new Map(); // user Task ID/Number from Course sheet -> DB task id
    const unitKeyToUnitId = new Map(); // user Unit ID/Number from Course sheet -> DB unit id
    const taskResolveCache = new Map(); // task key -> DB task id (or null)
    const unitResolveCache = new Map(); // unit key -> DB unit id (or null)

    // Resolve a spreadsheet Task ID/Number/Name to a DB task id in this course.
    // Prefer mappings created while importing the Course sheet; otherwise look up
    // existing course tasks by task_number, DB id, sort_order, or name.
    async function resolveTaskId(taskKeyRaw) {
        const key = (taskKeyRaw || '').toString().trim();
        if (!key) return null;
        if (taskResolveCache.has(key)) return taskResolveCache.get(key);

        const mapped = taskKeyToTaskId.get(key) || null;
        if (mapped) {
            taskResolveCache.set(key, mapped);
            return mapped;
        }

        let row = null;
        const n = parseInt(key, 10);
        if (!Number.isNaN(n)) {
            // Prefer user-facing task_number (what templates export as Task ID)
            row = await get(
                'SELECT id FROM tasks WHERE task_number = ? AND course_id = ?',
                [n, req.courseId]
            );
            if (!row) {
                row = await get(
                    'SELECT id FROM tasks WHERE id = ? AND course_id = ?',
                    [n, req.courseId]
                );
            }
            if (!row) {
                // Legacy: treat n as 1-based index mapped to sort_order
                const sortOrder = n > 0 ? n - 1 : n;
                row = await get(
                    'SELECT id FROM tasks WHERE sort_order = ? AND course_id = ?',
                    [sortOrder, req.courseId]
                );
            }
        }

        if (!row) {
            row = await get(
                'SELECT id FROM tasks WHERE name = ? AND course_id = ?',
                [key, req.courseId]
            );
        }

        const id = row ? row.id : null;
        taskResolveCache.set(key, id);
        return id;
    }

    // Resolve a spreadsheet Unit ID/Number/Name to a DB unit id in this course.
    // Templates export Unit ID as visible unit number (sort_order + 1), not DB id.
    async function resolveUnitId(unitKeyRaw) {
        const key = (unitKeyRaw || '').toString().trim();
        if (!key) return null;
        if (unitResolveCache.has(key)) return unitResolveCache.get(key);

        const mapped = unitKeyToUnitId.get(key) || null;
        if (mapped) {
            unitResolveCache.set(key, mapped);
            return mapped;
        }

        let row = null;
        const n = parseInt(key, 10);
        if (!Number.isNaN(n)) {
            // Prefer exported Unit Number (sort_order + 1)
            const sortOrder = n > 0 ? n - 1 : n;
            row = await get(
                'SELECT id FROM units WHERE course_id = ? AND sort_order = ?',
                [req.courseId, sortOrder]
            );
            if (!row) {
                row = await get(
                    'SELECT id FROM units WHERE course_id = ? AND id = ?',
                    [req.courseId, n]
                );
            }
        }

        if (!row) {
            row = await get(
                'SELECT id FROM units WHERE course_id = ? AND name = ?',
                [req.courseId, key]
            );
        }

        const id = row ? row.id : null;
        unitResolveCache.set(key, id);
        return id;
    }

    function addResultForType(type, name, status, stats) {
        results.push({
            type,
            name,
            status,
            inserted: (stats && stats.inserted) || 0,
            updated: (stats && stats.updated) || 0,
            duplicates: (stats && stats.duplicates) || 0,
            total: (stats && stats.total) || 0,
            errors: (stats && stats.errors) || []
        });
    }

    function normalizeKey(s) {
        return (s || '')
            .toString()
            .trim()
            .toLowerCase()
            .replace(/\s+/g, ' ');
    }

    function getField(values, aliases) {
        const keys = Object.keys(values || {});
        const want = aliases.map(normalizeKey);
        for (const key of keys) {
            const nk = normalizeKey(key);
            if (want.includes(nk)) {
                return values[key];
            }
        }
        return '';
    }

    async function withTransaction(fn) {
        await run('BEGIN');
        try {
            const result = await fn();
            await run('COMMIT');
            return result;
        } catch (err) {
            try {
                await run('ROLLBACK');
            } catch (e) {
                // ignore rollback errors
            }
            throw err;
        }
    }

    async function importStructureSheet(sheet) {
        const stats = {
            inserted: 0,
            updated: 0,
            duplicates: 0,
            total: sheet.rows.length,
            errors: []
        };

        if (!sheet.headers || !sheet.headers.length || !sheet.rows.length) {
            stats.errors.push({
                rowNumber: 1,
                message: 'Sheet appears to have no headers or data rows.'
            });
            return { status: 'failed', stats };
        }

        const hasTaskName = sheet.headers.some(h => normalizeKey(h) === normalizeKey('Task Name'));
        if (!hasTaskName) {
            stats.errors.push({
                rowNumber: 1,
                message: 'Required column "Task Name" is missing.'
            });
            return { status: 'failed', stats };
        }

        const rowErrors = [];
        sheet.rows.forEach(r => {
            const values = r.values || {};
            const taskName = getField(values, ['Task Name']);
            if (!taskName) {
                rowErrors.push({
                    rowNumber: r.rowNumber,
                    message: 'Task Name is required.'
                });
            }
        });

        if (rowErrors.length) {
            stats.errors = rowErrors;
            return { status: 'failed', stats };
        }

        try {
            await withTransaction(async () => {
                for (const r of sheet.rows) {
                    const values = r.values || {};
                    const unitKeyRaw = getField(values, ['Unit ID', 'Unit Number']);
                    const taskKeyRaw = getField(values, ['Task ID', 'Task Number']);
                    const unitName = getField(values, ['Unit Name']);
                    const taskName = getField(values, ['Task Name']);
                    const taskTarget = getField(values, ['Task Target', 'Target']);
                    const taskDescription = getField(values, ['Task Description']);

                    // Parse incoming Task Number from the spreadsheet once per row.
                    const taskNumberRaw = taskKeyRaw != null ? String(taskKeyRaw).trim() : '';
                    const incomingNumber = taskNumberRaw ? parseInt(taskNumberRaw, 10) : null;

                    let unitId = null;
                    if (unitName) {
                        const existingUnit = await get(
                            'SELECT id FROM units WHERE course_id = ? AND name = ?',
                            [req.courseId, unitName]
                        );
                        if (existingUnit) {
                            unitId = existingUnit.id;
                        } else {
                            const maxOrder = await get(
                                'SELECT COALESCE(MAX(sort_order), -1) + 1 as n FROM units WHERE course_id = ?',
                                [req.courseId]
                            );
                            await run(
                                'INSERT INTO units (course_id, name, sort_order) VALUES (?, ?, ?)',
                                [req.courseId, unitName, maxOrder.n]
                            );
                            const row = await get(
                                'SELECT id FROM units WHERE course_id = ? AND name = ? ORDER BY id DESC LIMIT 1',
                                [req.courseId, unitName]
                            );
                            unitId = row ? row.id : null;
                            stats.inserted += 1;
                        }
                    }

                    // Record mapping from user Unit ID/Number (from Course sheet) to DB unit id
                    if (unitKeyRaw && unitId) {
                        const unitKey = unitKeyRaw.toString().trim();
                        if (unitKey) {
                            unitKeyToUnitId.set(unitKey, unitId);
                        }
                    }

                    const task = await get(
                        'SELECT id, name, target, description, task_number FROM tasks WHERE course_id = ? AND name = ? AND (target IS ? OR target = ?)',
                        [req.courseId, taskName, taskTarget || null, taskTarget || null]
                    );

                    let taskId;
                    if (task) {
                        taskId = task.id;

                        // Decide whether this row is effectively a duplicate.
                        const existingDesc = (task.description || '').trim();
                        const incomingDesc = (taskDescription || '').trim();
                        const existingNumber = typeof task.task_number === 'number' ? task.task_number : null;

                        const isSameDescription = existingDesc === incomingDesc || (!existingDesc && !incomingDesc);
                        const isSameNumber = (
                            (existingNumber == null && (incomingNumber == null || Number.isNaN(incomingNumber))) ||
                            (existingNumber != null && incomingNumber != null && existingNumber === incomingNumber)
                        );

                        if (isSameDescription && isSameNumber) {
                            // Treat as duplicate; nothing to change.
                            stats.duplicates += 1;
                        } else {
                            // Update description / task_number from the sheet when they differ.
                            let newNumber = existingNumber;
                            if (incomingNumber != null && !Number.isNaN(incomingNumber) && incomingNumber > 0) {
                                newNumber = incomingNumber;
                            }
                            await run(
                                'UPDATE tasks SET description = ?, task_number = ? WHERE id = ?',
                                [incomingDesc || null, newNumber, taskId]
                            );
                            stats.updated += 1;
                        }
                    } else {
                        const maxOrderTask = await get(
                            'SELECT COALESCE(MAX(sort_order), -1) + 1 as n FROM tasks WHERE course_id = ?',
                            [req.courseId]
                        );
                        // Prefer explicit Task Number from the sheet; otherwise fall back
                        // to a sensible default based on sort order.
                        let taskNumber = null;
                        if (incomingNumber != null && !Number.isNaN(incomingNumber) && incomingNumber > 0) {
                            taskNumber = incomingNumber;
                        } else {
                            taskNumber = maxOrderTask.n + 1;
                        }
                        await run(
                            'INSERT INTO tasks (course_id, name, target, description, task_number, sort_order) VALUES (?, ?, ?, ?, ?, ?)',
                            [
                                req.courseId,
                                taskName,
                                taskTarget || null,
                                (taskDescription || '').trim() || null,
                                taskNumber,
                                maxOrderTask.n
                            ]
                        );
                        const row = await get(
                            'SELECT id FROM tasks WHERE course_id = ? AND name = ? ORDER BY id DESC LIMIT 1',
                            [req.courseId, taskName]
                        );
                        taskId = row ? row.id : null;
                        stats.inserted += 1;
                    }

                    // Record mapping from user Task ID/Number (from Course sheet) to DB task id
                    if (taskKeyRaw && taskId) {
                        const key = taskKeyRaw.toString().trim();
                        if (key) {
                            taskKeyToTaskId.set(key, taskId);
                        }
                    }

                    if (unitId && taskId) {
                        await run(
                            'INSERT OR IGNORE INTO unit_tasks (unit_id, task_id, sort_order) VALUES (?, ?, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM unit_tasks WHERE unit_id = ?))',
                            [unitId, taskId, unitId]
                        );
                    }
                }
            });
        } catch (err) {
            console.error('Error importing structure sheet:', err);
            stats.errors.push({
                rowNumber: 1,
                message: 'Unexpected error while writing data: ' + (err.message || err.toString())
            });
            return { status: 'failed', stats };
        }

        return { status: 'ok', stats };
    }

    async function importVocabSheet(sheet) {
        const stats = {
            inserted: 0,
            updated: 0,
            duplicates: 0,
            total: sheet.rows.length,
            errors: []
        };

        if (!sheet.headers || !sheet.headers.length || !sheet.rows.length) {
            stats.errors.push({
                rowNumber: 1,
                message: 'Sheet appears to have no headers or data rows.'
            });
            return { status: 'failed', stats };
        }

        const hasTerm = sheet.headers.some(h => normalizeKey(h) === normalizeKey('Word') || normalizeKey(h) === normalizeKey('Term'));
        if (!hasTerm) {
            stats.errors.push({
                rowNumber: 1,
                message: 'Required column "Word" (or Term) is missing.'
            });
            return { status: 'failed', stats };
        }
        const hasTaskRef = sheet.headers.some(
            h => normalizeKey(h) === normalizeKey('Task ID') || normalizeKey(h) === normalizeKey('Task Number')
        );
        const hasUnitRef = sheet.headers.some(
            h =>
                normalizeKey(h) === normalizeKey('Unit ID') ||
                normalizeKey(h) === normalizeKey('Unit Number') ||
                normalizeKey(h) === normalizeKey('Unit Name')
        );

        const rowErrors = [];
        for (const r of sheet.rows) {
            const values = r.values || {};
            const term = getField(values, ['Word', 'Term']);
            if (!term) {
                rowErrors.push({
                    rowNumber: r.rowNumber,
                    message: 'Vocab word is required.'
                });
            }

            if (hasTaskRef) {
                const taskKeyRaw = getField(values, ['Task ID', 'Task Number']);
                const key = (taskKeyRaw || '').toString().trim();
                if (key) {
                    // Prefer Course-sheet mapping; otherwise resolve against existing
                    // tasks in this course (task_number / id / name).
                    const taskId = await resolveTaskId(key);
                    if (!taskId) {
                        rowErrors.push({
                            rowNumber: r.rowNumber,
                            message:
                                'Task identifier "' +
                                key +
                                '" does not match any task in this course.'
                        });
                    }
                }
            }

            if (hasUnitRef) {
                const unitKeyRaw = getField(values, ['Unit ID', 'Unit Number', 'Unit Name']);
                const unitKey = (unitKeyRaw || '').toString().trim();
                if (unitKey) {
                    // Prefer Course-sheet mapping; otherwise resolve against existing
                    // units in this course (unit number / id / name).
                    const unitId = await resolveUnitId(unitKey);
                    if (!unitId) {
                        rowErrors.push({
                            rowNumber: r.rowNumber,
                            message: 'Unit reference "' + unitKey + '" does not match any unit in this course.'
                        });
                    }
                }
            }
        }

        if (rowErrors.length) {
            stats.errors = rowErrors;
            return { status: 'failed', stats };
        }

        try {
            await withTransaction(async () => {
                for (const r of sheet.rows) {
                    const values = r.values || {};
                    const term = getField(values, ['Word', 'Term']);
                    let definition = getField(values, ['Definition', 'Meaning']);
                    definition = (definition || '').trim();

                    const existing = await get(
                        'SELECT id FROM vocab_terms WHERE course_id = ? AND term = ?',
                        [req.courseId, term]
                    );
                    let vocabId = null;
                    if (existing) {
                        await run(
                            'UPDATE vocab_terms SET definition = ? WHERE id = ?',
                            [definition || null, existing.id]
                        );
                        vocabId = existing.id;
                        stats.updated += 1;
                    } else {
                        const maxOrder = await get(
                            'SELECT COALESCE(MAX(sort_order), -1) + 1 as n FROM vocab_terms WHERE course_id = ?',
                            [req.courseId]
                        );
                        await run(
                            'INSERT INTO vocab_terms (course_id, term, definition, sort_order) VALUES (?, ?, ?, ?)',
                            [req.courseId, term, definition || null, maxOrder.n]
                        );
                        const inserted = await get(
                            'SELECT id FROM vocab_terms WHERE course_id = ? AND term = ? ORDER BY id DESC LIMIT 1',
                            [req.courseId, term]
                        );
                        vocabId = inserted ? inserted.id : null;
                        stats.inserted += 1;
                    }

                    // Associate uploaded vocab to units.
                    // Priority:
                    // 1) Explicit unit reference columns (Unit ID/Unit Number/Unit Name)
                    // 2) Unit(s) inferred from Task ID/Task Number against existing course tasks
                    if (vocabId) {
                        const unitIds = [];

                        const unitKeyRaw = getField(values, ['Unit ID', 'Unit Number', 'Unit Name']);
                        const unitKey = (unitKeyRaw || '').toString().trim();
                        if (unitKey) {
                            const resolvedUnitId = await resolveUnitId(unitKey);
                            if (resolvedUnitId && !unitIds.includes(resolvedUnitId)) {
                                unitIds.push(resolvedUnitId);
                            }
                        } else {
                            const taskKeyRaw = getField(values, ['Task ID', 'Task Number']);
                            const taskKey = (taskKeyRaw || '').toString().trim();
                            if (taskKey) {
                                const mappedTaskId = await resolveTaskId(taskKey);
                                if (mappedTaskId) {
                                    const unitRows = await all(
                                        'SELECT unit_id FROM unit_tasks WHERE task_id = ? ORDER BY sort_order, unit_id',
                                        [mappedTaskId]
                                    );
                                    (unitRows || []).forEach(ur => {
                                        if (ur.unit_id != null && !unitIds.includes(ur.unit_id)) {
                                            unitIds.push(ur.unit_id);
                                        }
                                    });
                                }
                            }
                        }

                        for (const unitId of unitIds) {
                            const maxUnitOrder = await get(
                                'SELECT COALESCE(MAX(sort_order), -1) + 1 as n FROM unit_vocab WHERE unit_id = ?',
                                [unitId]
                            );
                            await run(
                                'INSERT OR IGNORE INTO unit_vocab (unit_id, vocab_term_id, sort_order) VALUES (?, ?, ?)',
                                [unitId, vocabId, maxUnitOrder.n]
                            );
                        }
                    }
                }
            });
        } catch (err) {
            console.error('Error importing vocab sheet:', err);
            stats.errors.push({
                rowNumber: 1,
                message: 'Unexpected error while writing data: ' + (err.message || err.toString())
            });
            return { status: 'failed', stats };
        }

        return { status: 'ok', stats };
    }

    async function importQuestionsSheet(sheet) {
        const stats = {
            inserted: 0,
            updated: 0,
            duplicates: 0,
            total: sheet.rows.length,
            errors: []
        };

        if (!sheet.headers || !sheet.headers.length || !sheet.rows.length) {
            stats.errors.push({
                rowNumber: 1,
                message: 'Sheet appears to have no headers or data rows.'
            });
            return { status: 'failed', stats };
        }

        const hasTaskId = sheet.headers.some(h => normalizeKey(h) === normalizeKey('Task ID') || normalizeKey(h) === normalizeKey('Task Number'));
        const hasPrompt = sheet.headers.some(h => normalizeKey(h) === normalizeKey('Question') || normalizeKey(h) === normalizeKey('Prompt'));
        if (!hasTaskId || !hasPrompt) {
            stats.errors.push({
                rowNumber: 1,
                message: 'Required columns "Task ID/Task Number" and "Question" (or Prompt) are missing.'
            });
            return { status: 'failed', stats };
        }

        const rowErrors = [];
        for (const r of sheet.rows) {
            const values = r.values || {};
            const taskIdRaw = getField(values, ['Task ID', 'Task Number']);
            const prompt = getField(values, ['Question', 'Prompt']);
            const answers = [];
            for (let i = 1; i <= 6; i++) {
                const label = i === 1 ? 'Answer 1' : 'Answer ' + i;
                const v = getField(values, [label]);
                if (v) answers.push(v);
            }

            const rowNum = r.rowNumber;
            if (!prompt) {
                rowErrors.push({
                    rowNumber: rowNum,
                    message: 'Question text is required.'
                });
                continue;
            }
            if (!answers.length) {
                rowErrors.push({
                    rowNumber: rowNum,
                    message: 'At least one answer is required.'
                });
                continue;
            }

            const taskId = await resolveTaskId(taskIdRaw);
            if (!taskId) {
                rowErrors.push({
                    rowNumber: rowNum,
                    message: 'Task identifier "' + taskIdRaw + '" does not match any task in this course.'
                });
                continue;
            }
        }

        if (rowErrors.length) {
            stats.errors = rowErrors;
            return { status: 'failed', stats };
        }

        try {
            await withTransaction(async () => {
                for (const r of sheet.rows) {
                    const values = r.values || {};
                    const taskKeyRaw = getField(values, ['Task ID', 'Task Number']);
                    const taskId = await resolveTaskId(taskKeyRaw);
                    if (!taskId) {
                        throw new Error('Task identifier "' + taskKeyRaw + '" does not match any task in this course.');
                    }
                    const prompt = getField(values, ['Question', 'Prompt']);
                    const answers = [];
                    for (let i = 1; i <= 6; i++) {
                        const label = i === 1 ? 'Answer 1' : 'Answer ' + i;
                        const v = getField(values, [label]);
                        if (v) answers.push(v);
                    }

                    let correctIndex = null;
                    const correctIndexRaw = getField(values, ['Correct Index', 'Correct Option']);
                    const correctAnswerText = getField(values, ['Correct Answer']);

                    if (correctIndexRaw) {
                        const n = parseInt(correctIndexRaw, 10);
                        if (Number.isFinite(n)) {
                            // Treat both 0-based and 1-based, but clamp.
                            const zeroBased = n > 0 ? n - 1 : n;
                            if (zeroBased >= 0 && zeroBased < answers.length) {
                                correctIndex = zeroBased;
                            }
                        }
                    }

                    if (correctIndex == null && correctAnswerText) {
                        const idx = answers.findIndex(a => a === correctAnswerText);
                        if (idx >= 0) {
                            correctIndex = idx;
                        }
                    }

                    if (correctIndex == null) {
                        throw new Error(
                            'Could not determine correct answer for row ' + r.rowNumber + ' (question: ' + prompt + ').'
                        );
                    }

                    const correctAnswer = answers[correctIndex] || '';
                    const computedTime = getQuestionTime(prompt, answers);
                    const importedTimeRaw = getField(values, ['Time', 'Time (sec)', 'Time limit', 'Time limit (sec)']);
                    const resolvedTime = normalizeQuestionTime(importedTimeRaw, computedTime);

                    const existing = await get(
                        'SELECT id FROM questions WHERE task_id = ? AND prompt = ?',
                        [taskId, prompt]
                    );
                    if (existing) {
                        await run(
                            'UPDATE questions SET answers = ?, correct_answer = ?, correct_index = ?, time = ? WHERE id = ?',
                            [JSON.stringify(answers), correctAnswer, correctIndex, resolvedTime, existing.id]
                        );
                        stats.updated += 1;
                    } else {
                        await run(
                            'INSERT INTO questions (task_id, prompt, correct_answer, correct_index, answers, time) VALUES (?, ?, ?, ?, ?, ?)',
                            [taskId, prompt, correctAnswer, correctIndex, JSON.stringify(answers), resolvedTime]
                        );
                        stats.inserted += 1;
                    }
                }
            });
        } catch (err) {
            console.error('Error importing questions sheet:', err);
            stats.errors.push({
                rowNumber: 1,
                message: 'Unexpected error while writing data: ' + (err.message || err.toString())
            });
            return { status: 'failed', stats };
        }

        return { status: 'ok', stats };
    }

    for (const sheet of stored.sheets) {
        const wants =
            (sheet.type === 'structure' && includeStructure) ||
            (sheet.type === 'vocab' && includeVocab) ||
            (sheet.type === 'questions' && includeQuestions);

        if (!wants) {
            addResultForType(sheet.type, sheet.name, 'skipped', null);
            continue;
        }

        if (sheet.type === 'structure') {
            const { status, stats } = await importStructureSheet(sheet);
            addResultForType(sheet.type, sheet.name, status, stats);
        } else if (sheet.type === 'vocab') {
            const { status, stats } = await importVocabSheet(sheet);
            addResultForType(sheet.type, sheet.name, status, stats);
        } else if (sheet.type === 'questions') {
            const { status, stats } = await importQuestionsSheet(sheet);
            addResultForType(sheet.type, sheet.name, status, stats);
        } else {
            addResultForType(sheet.type, sheet.name, 'skipped', null);
        }
    }

    res.render('teacher/import-result', {
        user: req.session.user,
        course: req.course,
        results
    });
});

router.get('/courses/new', (req, res) => {
    res.render('teacher/course-form', { user: req.session.user, course: null });
});

router.post('/courses', async (req, res) => {
    const userId = req.session.userId;
    const { name, is_public } = req.body || {};
    if (!name) return res.redirect('/courses/new');
    const maxOrder = await get('SELECT COALESCE(MAX(sort_order), -1) + 1 as n FROM courses WHERE owner_id = ?', [userId]);
    await run('INSERT INTO courses (owner_id, name, is_public, sort_order) VALUES (?, ?, ?, ?)', [userId, name.trim(), is_public ? 1 : 0, maxOrder.n]);
    const row = await get('SELECT id FROM courses ORDER BY id DESC LIMIT 1');
    res.redirect('/courses#course-' + row.id);
});

router.post('/courses/:id/delete', requireCourseOwner, async (req, res) => {
    const courseId = req.courseId;
    try {
        // 1) Clean up mastery for students in any class that had this course.
        const classRows = await all(
            'SELECT DISTINCT class_id FROM class_courses WHERE course_id = ?',
            [courseId]
        );
        if (classRows && classRows.length) {
            const classIds = classRows.map(r => r.class_id);
            const placeholders = classIds.map(() => '?').join(',');
            const memberRows = await all(
                `SELECT DISTINCT user_id
                 FROM class_members
                 WHERE class_id IN (${placeholders})`,
                classIds
            );
            const memberIds = (memberRows || []).map(r => r.user_id);
            if (memberIds.length) {
                const memberPlaceholders = memberIds.map(() => '?').join(',');
                await run(
                    `DELETE FROM task_mastery
                     WHERE course_id = ?
                       AND user_id IN (${memberPlaceholders})`,
                    [courseId, ...memberIds]
                );
            }
        }

        // 2) Delete quiz attempts (answers cascade via FK) for quizzes in this course.
        const quizRows = await all('SELECT id FROM quizzes WHERE course_id = ?', [courseId]);
        if (quizRows && quizRows.length) {
            const quizIds = quizRows.map(r => r.id);
            const quizPlaceholders = quizIds.map(() => '?').join(',');
            await run(
                `DELETE FROM quiz_attempts WHERE quiz_id IN (${quizPlaceholders})`,
                quizIds
            );
        }

        // 3) Delete questions (and any quiz_questions that reference them) for tasks in this course.
        const taskRows = await all('SELECT id FROM tasks WHERE course_id = ?', [courseId]);
        if (taskRows && taskRows.length) {
            const taskIds = taskRows.map(r => r.id);
            const taskPlaceholders = taskIds.map(() => '?').join(',');
            const questionRows = await all(
                `SELECT id FROM questions WHERE task_id IN (${taskPlaceholders})`,
                taskIds
            );
            if (questionRows && questionRows.length) {
                const questionIds = questionRows.map(r => r.id);
                const qPlaceholders = questionIds.map(() => '?').join(',');
                await run(
                    `DELETE FROM quiz_questions WHERE question_id IN (${qPlaceholders})`,
                    questionIds
                );
                await run(
                    `DELETE FROM questions WHERE id IN (${qPlaceholders})`,
                    questionIds
                );
            }
        }

        // 4) Delete tasks, units, vocab, and quizzes for this course.
        await run('UPDATE classes SET focused_course_id = NULL WHERE focused_course_id = ?', [courseId]);
        await run('DELETE FROM tasks WHERE course_id = ?', [courseId]);
        await run('DELETE FROM vocab_terms WHERE course_id = ?', [courseId]);
        await run('DELETE FROM units WHERE course_id = ?', [courseId]);
        await run('DELETE FROM quizzes WHERE course_id = ?', [courseId]);
    } catch (err) {
        console.error('Error cleaning up task_mastery when deleting course', courseId, err);
    }

    await run('DELETE FROM courses WHERE id = ?', [courseId]);
    res.redirect('/courses');
});

router.post('/courses/:id', requireCourseOwner, async (req, res) => {
    const { name, is_public } = req.body || {};
    if (!name || !name.trim()) return res.redirect('/courses');
    await run('UPDATE courses SET name = ?, is_public = ? WHERE id = ?', [name.trim(), is_public ? 1 : 0, req.courseId]);
    res.redirect('/courses#course-' + req.courseId);
});

// AJAX endpoint: search questions in this course by prompt text (partial match).
router.get('/courses/:courseId/questions/search', requireCourseOwner, async (req, res) => {
    const courseId = req.courseId;
    const q = (req.query && req.query.q ? String(req.query.q) : '').trim();
    if (!q) return res.json([]);

    const like = '%' + q.replace(/%/g, '\\%').replace(/_/g, '\\_') + '%';
    const rows = await all(
        `SELECT q.id, q.prompt, q.task_id, t.name AS task_name
         FROM questions q
         JOIN tasks t ON q.task_id = t.id
         WHERE t.course_id = ? AND q.prompt LIKE ? ESCAPE '\\'
         ORDER BY q.id DESC
         LIMIT 50`,
        [courseId, like]
    );
    res.json(rows || []);
});

router.get('/courses/:courseId/tasks', requireCourseOwner, async (req, res) => {
    const tasks = await all(
        'SELECT id, name, target, description, task_number, sort_order FROM tasks WHERE course_id = ? ORDER BY sort_order, id',
        [req.courseId]
    );
    if (tasks.length > 0) {
        const taskIds = tasks.map(t => t.id);
        const placeholders = taskIds.map(() => '?').join(',');
        const counts = await all('SELECT task_id, COUNT(*) as c FROM questions WHERE task_id IN (' + placeholders + ') GROUP BY task_id', taskIds);
        const countByTask = {};
        counts.forEach(r => { countByTask[r.task_id] = r.c; });
        tasks.forEach(t => { t.questionCount = countByTask[t.id] || 0; });
    }
    res.render('teacher/task-list', { user: req.session.user, course: req.course, tasks });
});

router.get('/courses/:courseId/tasks/new', requireCourseOwner, (req, res) => {
    res.render('teacher/task-form', { user: req.session.user, course: req.course, task: null });
});

router.post('/courses/:courseId/tasks', requireCourseOwner, async (req, res) => {
    const { name, target, description } = req.body || {};
    if (!name || !name.trim()) return res.redirect('/courses/' + req.courseId + '/tasks/new');
    const maxOrder = await get('SELECT COALESCE(MAX(sort_order), -1) + 1 as n FROM tasks WHERE course_id = ?', [req.courseId]);
    await run(
        'INSERT INTO tasks (course_id, name, target, description, sort_order) VALUES (?, ?, ?, ?, ?)',
        [req.courseId, name.trim(), (target || '').trim(), (description || '').trim() || null, maxOrder.n]
    );
    const row = await get('SELECT id FROM tasks ORDER BY id DESC LIMIT 1');
    res.redirect('/courses/' + req.courseId + '/tasks/' + row.id);
});

router.get('/courses/:courseId/tasks/:tid', requireCourseOwner, async (req, res) => {
    const taskId = parseInt(req.params.tid);
    const task = await get(
        'SELECT id, name, target, description, task_number, sort_order FROM tasks WHERE id = ? AND course_id = ?',
        [taskId, req.courseId]
    );
    if (!task) return res.redirect('/courses/' + req.courseId + '/tasks');
    const questions = await all(
        "SELECT id, prompt, correct_answer, correct_index, answers, time FROM questions WHERE task_id = ? AND COALESCE(quality, '') != 'bad' ORDER BY id",
        [taskId]
    );
    const questionsParsed = questions.map(q => ({ ...q, answers: typeof q.answers === 'string' ? JSON.parse(q.answers) : q.answers }));
    res.render('teacher/task-edit', { user: req.session.user, course: req.course, task, questions: questionsParsed });
});

router.post('/courses/:courseId/tasks/:tid', requireCourseOwner, async (req, res) => {
    const taskId = parseInt(req.params.tid);
    const task = await get('SELECT id, sort_order FROM tasks WHERE id = ? AND course_id = ?', [taskId, req.courseId]);
    if (!task) return res.redirect('/courses/' + req.courseId + '/tasks');
    const { name, target, description, task_number } = req.body || {};
    const currentOrder = task.sort_order != null ? task.sort_order : 0;
    const newOrder = task_number != null ? Math.max(0, parseInt(task_number, 10) - 1) : null;
    if (newOrder !== null && newOrder !== currentOrder) {
        if (newOrder < currentOrder) {
            await run('UPDATE tasks SET sort_order = sort_order + 1 WHERE course_id = ? AND id != ? AND sort_order >= ? AND sort_order < ?',
                [req.courseId, taskId, newOrder, currentOrder]);
        } else {
            await run('UPDATE tasks SET sort_order = sort_order - 1 WHERE course_id = ? AND id != ? AND sort_order > ? AND sort_order <= ?',
                [req.courseId, taskId, currentOrder, newOrder]);
        }
        await run('UPDATE tasks SET sort_order = ? WHERE id = ?', [newOrder, taskId]);
    }
    if (name !== undefined || target !== undefined || description !== undefined) {
        await run(
            'UPDATE tasks SET name = ?, target = ?, description = ? WHERE id = ?',
            [(name || '').trim(), (target || '').trim(), (description || '').trim() || null, taskId]
        );
    }
    const referer = req.get('Referer') || '';
    if (referer.indexOf('/tasks/' + taskId) !== -1 && referer.indexOf('/questions') === -1) {
        res.redirect('/courses/' + req.courseId + '/tasks/' + taskId);
    } else {
        res.redirect('/courses/' + req.courseId + '/tasks#task-' + taskId);
    }
});

router.post('/courses/:courseId/tasks/:tid/delete', requireCourseOwner, async (req, res) => {
    const taskId = parseInt(req.params.tid);
    const task = await get('SELECT id FROM tasks WHERE id = ? AND course_id = ?', [taskId, req.courseId]);
    if (task) {
        try {
            // Delete quiz_questions that reference any questions for this task
            const questionRows = await all(
                'SELECT id FROM questions WHERE task_id = ?',
                [taskId]
            );
            if (questionRows && questionRows.length) {
                const questionIds = questionRows.map(r => r.id);
                const qPlaceholders = questionIds.map(() => '?').join(',');
                await run(
                    `DELETE FROM quiz_questions WHERE question_id IN (${qPlaceholders})`,
                    questionIds
                );
                await run(
                    `DELETE FROM questions WHERE id IN (${qPlaceholders})`,
                    questionIds
                );
            }

            // Remove mastery rows tied to this specific task.
            await run(
                'DELETE FROM task_mastery WHERE course_id = ? AND task_id = ?',
                [req.courseId, taskId]
            );

            // Remove any unit-task associations and finally the task itself.
            await run('DELETE FROM unit_tasks WHERE task_id = ?', [taskId]);
            await run('DELETE FROM tasks WHERE id = ?', [taskId]);
        } catch (err) {
            console.error('Error cascading deletes when deleting task', { courseId: req.courseId, taskId, err: err.message });
        }
    }
    res.redirect('/courses/' + req.courseId + '/tasks');
});

router.get('/courses/:courseId/tasks/:tid/questions/new', requireCourseOwner, (req, res) => {
    const taskId = parseInt(req.params.tid);
    res.render('teacher/question-form', { user: req.session.user, course: req.course, taskId, question: null, timeOptions: [15, 30, 60] });
});

router.post('/courses/:courseId/tasks/:tid/questions', requireCourseOwner, async (req, res) => {
    const taskId = parseInt(req.params.tid);
    const task = await get('SELECT id FROM tasks WHERE id = ? AND course_id = ?', [taskId, req.courseId]);
    if (!task) return res.redirect('/courses/' + req.courseId + '/tasks');
    const { prompt, correctAnswer, correctIndex, answers, quality, badReason } = req.body || {};
    const ans = typeof answers === 'string' ? (answers.trim() ? answers.split(/\n/).map(s => s.trim()).filter(Boolean) : []) : (answers || []);
    const idx = parseInt(correctIndex) || 0;
    const computedTime = getQuestionTime((prompt || '').trim(), ans);
    const time = normalizeQuestionTime(req.body && req.body.time, computedTime);

    if (quality === 'good' || quality === 'bad') {
        if (!prompt || !(prompt + '').trim()) {
            return res.status(400).json({ error: 'prompt required' });
        }
        if (quality === 'bad') {
            const badCount = await get('SELECT COUNT(*) as c FROM questions WHERE task_id = ? AND quality = ?', [taskId, 'bad']);
            if (badCount && badCount.c >= 10) {
                await run(
                    "DELETE FROM questions WHERE id = (SELECT id FROM questions WHERE task_id = ? AND quality = 'bad' ORDER BY id ASC LIMIT 1)",
                    [taskId]
                );
            }
        }
        await run(
            'INSERT INTO questions (task_id, prompt, correct_answer, correct_index, answers, time, quality, quality_reason, ai) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [taskId, (prompt || '').trim(), (correctAnswer || '').trim(), idx, JSON.stringify(ans), time, quality, (badReason || null), 1]
        );
        const row = await get('SELECT id FROM questions ORDER BY id DESC LIMIT 1');
        return res.status(201).json({ id: row.id });
    }

    await run('INSERT INTO questions (task_id, prompt, correct_answer, correct_index, answers, time) VALUES (?, ?, ?, ?, ?, ?)',
        [taskId, (prompt || '').trim(), (correctAnswer || '').trim(), idx, JSON.stringify(ans), time]);
    const row = await get('SELECT id FROM questions ORDER BY id DESC LIMIT 1');
    res.redirect('/courses/' + req.courseId + '/tasks/' + taskId + '#question-' + row.id);
});

router.get('/courses/:courseId/tasks/:tid/questions/:qid', requireCourseOwner, (req, res) => {
    res.redirect('/courses/' + req.courseId + '/tasks/' + req.params.tid + '#question-' + req.params.qid);
});

router.post('/courses/:courseId/tasks/:tid/questions/:qid', requireCourseOwner, async (req, res) => {
    const taskId = parseInt(req.params.tid);
    const questionId = parseInt(req.params.qid);
    const q = await get('SELECT q.id FROM questions q JOIN tasks t ON q.task_id = t.id WHERE q.id = ? AND t.course_id = ?', [questionId, req.courseId]);
    if (!q) return res.redirect('/courses/' + req.courseId + '/tasks/' + taskId);
    const { prompt, correctAnswer, correctIndex, answers } = req.body || {};
    const ans = typeof answers === 'string' ? (answers.trim() ? answers.split(/\n/).map(s => s.trim()).filter(Boolean) : []) : (answers || []);
    const idx = parseInt(correctIndex) || 0;
    const computedTime = getQuestionTime((prompt || '').trim(), ans);
    const time = normalizeQuestionTime(req.body && req.body.time, computedTime);
    await run('UPDATE questions SET prompt = ?, correct_answer = ?, correct_index = ?, answers = ?, time = ? WHERE id = ?',
        [(prompt || '').trim(), (correctAnswer || '').trim(), idx, JSON.stringify(ans), time, questionId]);
    res.redirect('/courses/' + req.courseId + '/tasks/' + taskId + '#question-' + questionId);
});

router.post('/courses/:courseId/tasks/:tid/questions/:qid/delete', requireCourseOwner, async (req, res) => {
    const taskId = parseInt(req.params.tid);
    const questionId = parseInt(req.params.qid);
    const q = await get('SELECT q.id FROM questions q JOIN tasks t ON q.task_id = t.id WHERE q.id = ? AND t.course_id = ?', [questionId, req.courseId]);
    if (q) await run('DELETE FROM questions WHERE id = ?', [questionId]);
    res.redirect('/courses/' + req.courseId + '/tasks/' + taskId);
});

function wantsJsonResponse(req) {
    return !!(req.xhr
        || (req.get('Accept') || '').includes('application/json')
        || (req.get('Content-Type') || '').includes('application/json'));
}

function parseQuestionAnswers(q) {
    if (!q) return null;
    const answers = typeof q.answers === 'string' ? JSON.parse(q.answers) : q.answers;
    return { ...q, answers };
}

async function createFormbarPollResponse(req, res, question, redirectUrl) {
    const wantsJson = wantsJsonResponse(req);
    const sendError = (status, message) => {
        if (wantsJson) return res.status(status).json({ ok: false, error: message });
        return res.status(status).send(message);
    };

    try {
        if (!question) return sendError(404, 'No eligible questions found');

        const token = req.session && req.session.token ? req.session.token : {};
        const formbarId = token.id != null ? token.id : token.sub;
        if (formbarId == null || formbarId === '') {
            return sendError(400, 'Your account is not linked to Formbar');
        }

        const parsed = parseQuestionAnswers(question);
        const result = await createPollFromQuestionForUser(formbarId, parsed);

        if (wantsJson) {
            return res.json({
                ok: true,
                classId: result.classId,
                className: result.className || null,
                questionId: question.id || null
            });
        }
        return res.redirect(redirectUrl || ('/courses/' + req.courseId));
    } catch (err) {
        console.error('Error creating Formbar poll:', err.message);
        const status = err.code === 'NO_ACTIVE_CLASS' ? 400 : (err.response && err.response.status) || 500;
        let message = err.message || 'Failed to create Formbar poll';
        if (err.response && err.response.data) {
            const data = err.response.data;
            if (typeof data === 'string' && data.trim()) message = data;
            else if (data.message) message = data.message;
            else if (data.error) message = data.error;
        }
        return sendError(status >= 400 && status < 600 ? status : 500, message);
    }
}

router.post('/courses/:courseId/formbar-poll', requireCourseOwner, async (req, res) => {
    const q = await get(
        `SELECT q.id, q.prompt, q.correct_answer, q.correct_index, q.answers, q.time
         FROM questions q
         JOIN tasks t ON q.task_id = t.id
         WHERE t.course_id = ? AND COALESCE(q.quality, '') != 'bad'
         ORDER BY RANDOM()
         LIMIT 1`,
        [req.courseId]
    );
    return createFormbarPollResponse(req, res, q, '/courses#course-' + req.courseId);
});

router.post('/courses/:courseId/units/:uid/formbar-poll', requireCourseOwner, async (req, res) => {
    const unitId = parseInt(req.params.uid, 10);
    const unit = await get('SELECT id FROM units WHERE id = ? AND course_id = ?', [unitId, req.courseId]);
    if (!unit) {
        if (wantsJsonResponse(req)) return res.status(404).json({ ok: false, error: 'Unit not found' });
        return res.redirect('/courses/' + req.courseId + '/units');
    }
    const q = await get(
        `SELECT q.id, q.prompt, q.correct_answer, q.correct_index, q.answers, q.time
         FROM questions q
         JOIN tasks t ON q.task_id = t.id
         JOIN unit_tasks ut ON ut.task_id = t.id
         WHERE ut.unit_id = ? AND t.course_id = ? AND COALESCE(q.quality, '') != 'bad'
         ORDER BY RANDOM()
         LIMIT 1`,
        [unitId, req.courseId]
    );
    return createFormbarPollResponse(req, res, q, '/courses/' + req.courseId + '/units#unit-' + unitId);
});

router.post('/courses/:courseId/tasks/:tid/formbar-poll', requireCourseOwner, async (req, res) => {
    const taskId = parseInt(req.params.tid, 10);
    const task = await get('SELECT id FROM tasks WHERE id = ? AND course_id = ?', [taskId, req.courseId]);
    if (!task) {
        if (wantsJsonResponse(req)) return res.status(404).json({ ok: false, error: 'Task not found' });
        return res.redirect('/courses/' + req.courseId + '/tasks');
    }
    const q = await get(
        `SELECT id, prompt, correct_answer, correct_index, answers, time
         FROM questions
         WHERE task_id = ? AND COALESCE(quality, '') != 'bad'
         ORDER BY RANDOM()
         LIMIT 1`,
        [taskId]
    );
    return createFormbarPollResponse(req, res, q, '/courses/' + req.courseId + '/tasks/' + taskId);
});

router.post('/courses/:courseId/tasks/:tid/questions/:qid/formbar-poll', requireCourseOwner, async (req, res) => {
    const taskId = parseInt(req.params.tid, 10);
    const questionId = parseInt(req.params.qid, 10);
    const task = await get('SELECT id FROM tasks WHERE id = ? AND course_id = ?', [taskId, req.courseId]);
    if (!task) {
        if (wantsJsonResponse(req)) return res.status(404).json({ ok: false, error: 'Task not found' });
        return res.redirect('/courses/' + req.courseId + '/tasks');
    }
    const q = await get(
        "SELECT id, prompt, correct_answer, correct_index, answers, time FROM questions WHERE id = ? AND task_id = ? AND COALESCE(quality, '') != 'bad'",
        [questionId, taskId]
    );
    return createFormbarPollResponse(req, res, q, '/courses/' + req.courseId + '/tasks/' + taskId + '#question-' + questionId);
});

router.get('/courses/:courseId/mastery', requireLogin, async (req, res) => {
    const courseId = parseInt(req.params.courseId);
    const requesterId = req.session.userId;
    if (!requesterId || !courseId) return res.redirect('/classes');

    const requestedUser = req.query.student != null
        ? await resolveUserFromParam(req.query.student)
        : null;
    if (req.query.student != null && !requestedUser) return res.redirect('/classes');
    const targetUser = requestedUser || await get(
        'SELECT id, username, formbar_id FROM users WHERE id = ?',
        [requesterId]
    );
    if (!targetUser) return res.redirect('/classes');

    const viewingAnotherStudent = Number(targetUser.id) !== Number(requesterId);
    if (viewingAnotherStudent && !isTeacher(req)) return res.redirect('/classes');

    const course = await get('SELECT id, name FROM courses WHERE id = ?', [courseId]);
    if (!course) return res.redirect('/classes');

    const enrolled = await get(
        `SELECT cm.user_id
         FROM class_members cm
         JOIN class_courses cc ON cc.class_id = cm.class_id
         WHERE cm.user_id = ? AND cc.course_id = ?`,
        [targetUser.id, courseId]
    );
    if (!enrolled) return res.redirect('/classes');

    const rows = await all(
        `SELECT t.id as task_id,
                COALESCE(tm.mastery, 0) as mastery,
                t.name as task_name,
                u.id as unit_id,
                u.name as unit_name,
                u.sort_order as unit_order,
                t.sort_order as task_order
         FROM tasks t
         LEFT JOIN unit_tasks ut ON ut.task_id = t.id
         LEFT JOIN units u ON ut.unit_id = u.id
         LEFT JOIN task_mastery tm
                ON tm.task_id = t.id
               AND tm.user_id = ?
               AND tm.course_id = ?
         WHERE t.course_id = ?
         ORDER BY unit_order, unit_id, task_order, t.id`,
        [targetUser.id, courseId, courseId]
    );

    const units = {};
    (rows || []).forEach(r => {
        const uid = r.unit_id || 0;
        if (!units[uid]) {
            units[uid] = {
                id: r.unit_id,
                name: r.unit_name || 'Ungrouped',
                tasks: []
            };
        }
        units[uid].tasks.push({
            taskId: r.task_id,
            taskName: r.task_name,
            mastery: r.mastery
        });
    });

    res.render('mastery/student', {
        user: req.session.user,
        course,
        masteryUser: targetUser,
        isOwnMastery: !viewingAnotherStudent,
        units: Object.values(units)
    });
});

router.get('/courses/:courseId/mastery/coach', requireLogin, async (req, res) => {
    const courseId = parseInt(req.params.courseId);
    const userId = req.session.userId;
    if (!userId || !courseId) return res.redirect('/classes');

    const course = await get('SELECT id, name FROM courses WHERE id = ?', [courseId]);
    if (!course) return res.redirect('/classes');

    const rows = await all(
        `SELECT tm.task_id, tm.mastery,
                t.name as task_name, t.target as task_target,
                u.id as unit_id, u.name as unit_name, u.sort_order as unit_order, t.sort_order as task_order
         FROM task_mastery tm
         JOIN tasks t ON tm.task_id = t.id
         LEFT JOIN unit_tasks ut ON ut.task_id = t.id
         LEFT JOIN units u ON ut.unit_id = u.id
         WHERE tm.user_id = ? AND tm.course_id = ?
         ORDER BY unit_order, unit_id, task_order, t.id`,
        [userId, courseId]
    );

    const unitsMap = {};
    const tasksForCoach = [];

    (rows || []).forEach(r => {
        const mastery = typeof r.mastery === 'number' ? r.mastery : 0;
        const include = mastery >= 0 && mastery <= 0.91;
        const unitId = r.unit_id || 0;
        if (!unitsMap[unitId]) {
            unitsMap[unitId] = {
                id: r.unit_id,
                name: r.unit_name || 'Ungrouped',
                masterySum: 0,
                masteryCount: 0
            };
        }
        if (include) {
            tasksForCoach.push({
                id: r.task_id,
                name: r.task_name,
                target: r.task_target || null,
                mastery
            });
        }
        // Track mastery per unit for context
        if (typeof mastery === 'number') {
            unitsMap[unitId].masterySum += mastery;
            unitsMap[unitId].masteryCount += 1;
        }
    });

    const unitsForCoach = Object.values(unitsMap)
        .map(u => {
            const avg =
                u.masteryCount > 0 ? u.masterySum / u.masteryCount : 0;
            return {
                id: u.id,
                name: u.name,
                mastery: avg
            };
        })
        // Only keep units that have at least one task in tasksForCoach
        .filter(u =>
            tasksForCoach.some(t => {
                // We don't have explicit unit id per task here; allow all units
                // but prefer to keep all so coach sees overall structure.
                return true;
            })
        );

    const plan = await getImprovementPlan({
        course,
        units: unitsForCoach,
        tasks: tasksForCoach,
        missedQuestions: []
    });

    res.render('quiz/coach', {
        user: req.session.user,
        classItem: null,
        quiz: { id: 0, name: course.name + ' - Mastery Coach' },
        attempt: null,
        course,
        plan
    });
});

router.post('/courses/:courseId/progress-test', requireLogin, async (req, res) => {
    const courseId = parseInt(req.params.courseId);
    const userId = req.session.userId;
    if (!userId || !courseId) return res.redirect('/classes');

    const classRow = await get(
        `SELECT DISTINCT c.id, c.name
         FROM classes c
         JOIN class_members cm ON cm.class_id = c.id
         JOIN class_courses cc ON cc.class_id = c.id
         WHERE cm.user_id = ? AND cc.course_id = ? AND (cm.is_active = 1 OR cm.role = 'teacher')
         ORDER BY cm.is_active DESC, c.sort_order, c.id
         LIMIT 1`,
        [userId, courseId]
    );
    if (!classRow) {
        return res.redirect('/classes');
    }

    const { createProgressAttempt } = require('../lib/progress-quiz');
    try {
        const attempt = await createProgressAttempt(userId, classRow.id, courseId);
        res.redirect('/progress/' + attempt.id + '/take/1');
    } catch (err) {
        console.error('Error creating progress test:', err.message);
        res.redirect('/courses/' + courseId + '/mastery');
    }
});

// Create an "Overall Knowledge" test attempt for the current student in the first matching class.
router.post('/courses/:courseId/overall-test', requireLogin, async (req, res) => {
    const courseId = parseInt(req.params.courseId);
    const userId = req.session.userId;
    if (!userId || !courseId) return res.redirect('/classes');

    const classRow = await get(
        `SELECT DISTINCT c.id, c.name
         FROM classes c
         JOIN class_members cm ON cm.class_id = c.id
         JOIN class_courses cc ON cc.class_id = c.id
         WHERE cm.user_id = ? AND cc.course_id = ? AND (cm.is_active = 1 OR cm.role = 'teacher')
         ORDER BY cm.is_active DESC, c.sort_order, c.id
         LIMIT 1`,
        [userId, courseId]
    );
    if (!classRow) {
        return res.redirect('/classes');
    }

    const { createOverallAttempt } = require('../lib/progress-quiz');
    try {
        const attempt = await createOverallAttempt(userId, classRow.id, courseId);
        res.redirect('/overall/' + attempt.id + '/take/1');
    } catch (err) {
        console.error('Error creating overall knowledge test:', err.message);
        res.redirect('/courses/' + courseId + '/mastery');
    }
});

router.get('/courses/:courseId/units', requireCourseOwner, async (req, res) => {
    const units = await all('SELECT id, name, sort_order FROM units WHERE course_id = ? ORDER BY sort_order, id', [req.courseId]);
    const allTasks = await all('SELECT id, name FROM tasks WHERE course_id = ? ORDER BY sort_order, id', [req.courseId]);
    const allVocab = await all('SELECT id, term, definition FROM vocab_terms WHERE course_id = ? ORDER BY sort_order, id', [req.courseId]);
    if (units.length === 0) {
        return res.render('teacher/unit-list', { user: req.session.user, course: req.course, units: [], allTasks, allVocab });
    }
    const unitIds = units.map(u => u.id);
    const placeholders = unitIds.map(() => '?').join(',');
    const unitTasksRows = await all(
        'SELECT ut.unit_id, ut.task_id, ut.sort_order, t.name, t.sort_order AS task_sort_order FROM unit_tasks ut JOIN tasks t ON ut.task_id = t.id WHERE ut.unit_id IN (' + placeholders + ') ORDER BY ut.unit_id, ut.sort_order',
        unitIds
    );
    const unitVocabRows = await all(
        'SELECT uv.unit_id, uv.vocab_term_id, uv.sort_order, v.term, v.definition FROM unit_vocab uv JOIN vocab_terms v ON uv.vocab_term_id = v.id WHERE uv.unit_id IN (' + placeholders + ') ORDER BY uv.unit_id, uv.sort_order',
        unitIds
    );
    const unitTasksByUnit = {};
    const unitVocabByUnit = {};
    unitIds.forEach(id => { unitTasksByUnit[id] = []; unitVocabByUnit[id] = []; });
    unitTasksRows.forEach(r => { unitTasksByUnit[r.unit_id].push({ task_id: r.task_id, sort_order: r.sort_order, name: r.name, task_sort_order: r.task_sort_order }); });
    unitVocabRows.forEach(r => { unitVocabByUnit[r.unit_id].push({ vocab_term_id: r.vocab_term_id, sort_order: r.sort_order, term: r.term, definition: r.definition }); });
    const unitsWithDetails = units.map(u => ({
        ...u,
        unitTasks: unitTasksByUnit[u.id] || [],
        unitVocab: unitVocabByUnit[u.id] || [],
        inUnitTaskIds: new Set((unitTasksByUnit[u.id] || []).map(t => t.task_id)),
        inUnitVocabIds: new Set((unitVocabByUnit[u.id] || []).map(v => v.vocab_term_id))
    }));
    const unitsWithAvailable = unitsWithDetails.map(u => ({
        ...u,
        allTasksAvailable: allTasks.filter(t => !u.inUnitTaskIds.has(t.id)),
        allVocabAvailable: allVocab.filter(v => !u.inUnitVocabIds.has(v.id))
    }));
    const unitsForView = unitsWithAvailable.map(({ inUnitTaskIds, inUnitVocabIds, ...u }) => u);
    res.render('teacher/unit-list', { user: req.session.user, course: req.course, units: unitsForView, allTasks, allVocab });
});

router.get('/courses/:courseId/units/new', requireCourseOwner, (req, res) => {
    res.render('teacher/unit-form', { user: req.session.user, course: req.course, unit: null });
});

router.post('/courses/:courseId/units', requireCourseOwner, async (req, res) => {
    const { name } = req.body || {};
    if (!name || !name.trim()) return res.redirect('/courses/' + req.courseId + '/units/new');
    const maxOrder = await get('SELECT COALESCE(MAX(sort_order), -1) + 1 as n FROM units WHERE course_id = ?', [req.courseId]);
    await run('INSERT INTO units (course_id, name, sort_order) VALUES (?, ?, ?)', [req.courseId, name.trim(), maxOrder.n]);
    const row = await get('SELECT id FROM units ORDER BY id DESC LIMIT 1');
    res.redirect('/courses/' + req.courseId + '/units#unit-' + row.id);
});

router.get('/courses/:courseId/units/:uid', requireCourseOwner, (req, res) => {
    res.redirect('/courses/' + req.courseId + '/units#unit-' + req.params.uid);
});

router.post('/courses/:courseId/units/:uid', requireCourseOwner, async (req, res) => {
    const unitId = parseInt(req.params.uid);
    const unit = await get('SELECT id FROM units WHERE id = ? AND course_id = ?', [unitId, req.courseId]);
    if (!unit) return res.redirect('/courses/' + req.courseId + '/units');
    const { name } = req.body || {};
    if (name !== undefined) await run('UPDATE units SET name = ? WHERE id = ?', [name.trim(), unitId]);
    res.redirect('/courses/' + req.courseId + '/units#unit-' + unitId);
});

router.post('/courses/:courseId/units/:uid/delete', requireCourseOwner, async (req, res) => {
    const unitId = parseInt(req.params.uid);
    const unit = await get('SELECT id FROM units WHERE id = ? AND course_id = ?', [unitId, req.courseId]);
    if (unit) {
        await run('DELETE FROM units WHERE id = ?', [unitId]);
    }
    res.redirect('/courses/' + req.courseId + '/units');
});

router.post('/courses/:courseId/units/:uid/tasks', requireCourseOwner, async (req, res) => {
    const unitId = parseInt(req.params.uid);
    const taskId = parseInt(req.body.task_id);
    const u = await get('SELECT id FROM units WHERE id = ? AND course_id = ?', [unitId, req.courseId]);
    const t = await get('SELECT id FROM tasks WHERE id = ? AND course_id = ?', [taskId, req.courseId]);
    if (u && t) {
        const maxOrder = await get('SELECT COALESCE(MAX(sort_order), -1) + 1 as n FROM unit_tasks WHERE unit_id = ?', [unitId]);
        await run('INSERT OR IGNORE INTO unit_tasks (unit_id, task_id, sort_order) VALUES (?, ?, ?)', [unitId, taskId, maxOrder.n]);
    }
    res.redirect('/courses/' + req.courseId + '/units#unit-' + unitId);
});

router.post('/courses/:courseId/units/:uid/tasks/:taskId/remove', requireCourseOwner, async (req, res) => {
    const unitId = parseInt(req.params.uid);
    const taskId = parseInt(req.params.taskId);
    await run('DELETE FROM unit_tasks WHERE unit_id = ? AND task_id = ?', [unitId, taskId]);
    res.redirect('/courses/' + req.courseId + '/units#unit-' + unitId);
});

router.post('/courses/:courseId/units/:uid/vocab', requireCourseOwner, async (req, res) => {
    const unitId = parseInt(req.params.uid);
    const vocabTermId = parseInt(req.body.vocab_term_id);
    const u = await get('SELECT id FROM units WHERE id = ? AND course_id = ?', [unitId, req.courseId]);
    const v = await get('SELECT id FROM vocab_terms WHERE id = ? AND course_id = ?', [vocabTermId, req.courseId]);
    if (u && v) {
        const maxOrder = await get('SELECT COALESCE(MAX(sort_order), -1) + 1 as n FROM unit_vocab WHERE unit_id = ?', [unitId]);
        await run('INSERT OR IGNORE INTO unit_vocab (unit_id, vocab_term_id, sort_order) VALUES (?, ?, ?)', [unitId, vocabTermId, maxOrder.n]);
    }
    res.redirect('/courses/' + req.courseId + '/units#unit-' + unitId);
});

router.post('/courses/:courseId/units/:uid/vocab/:vocabTermId/remove', requireCourseOwner, async (req, res) => {
    const unitId = parseInt(req.params.uid);
    const vocabTermId = parseInt(req.params.vocabTermId);
    await run('DELETE FROM unit_vocab WHERE unit_id = ? AND vocab_term_id = ?', [unitId, vocabTermId]);
    res.redirect('/courses/' + req.courseId + '/units#unit-' + unitId);
});

router.get('/courses/:courseId/vocab', requireCourseOwner, async (req, res) => {
    const terms = await all('SELECT id, term, definition, sort_order FROM vocab_terms WHERE course_id = ? ORDER BY term COLLATE NOCASE', [req.courseId]);
    res.render('teacher/vocab-list', { user: req.session.user, course: req.course, terms });
});

router.get('/courses/:courseId/vocab/new', requireCourseOwner, (req, res) => {
    res.render('teacher/vocab-form', { user: req.session.user, course: req.course, term: null });
});

router.post('/courses/:courseId/vocab', requireCourseOwner, async (req, res) => {
    const { term, definition } = req.body || {};
    if (!term || !term.trim()) return res.redirect('/courses/' + req.courseId + '/vocab/new');
    const maxOrder = await get('SELECT COALESCE(MAX(sort_order), -1) + 1 as n FROM vocab_terms WHERE course_id = ?', [req.courseId]);
    await run('INSERT INTO vocab_terms (course_id, term, definition, sort_order) VALUES (?, ?, ?, ?)', [req.courseId, term.trim(), (definition || '').trim() || null, maxOrder.n]);
    res.redirect('/courses/' + req.courseId + '/vocab');
});

router.get('/courses/:courseId/vocab/:vid/edit', requireCourseOwner, async (req, res) => {
    const vid = parseInt(req.params.vid);
    const term = await get('SELECT id, term, definition FROM vocab_terms WHERE id = ? AND course_id = ?', [vid, req.courseId]);
    if (!term) return res.redirect('/courses/' + req.courseId + '/vocab');
    res.render('teacher/vocab-form', { user: req.session.user, course: req.course, term });
});

router.post('/courses/:courseId/vocab/:vid', requireCourseOwner, async (req, res) => {
    const vid = parseInt(req.params.vid);
    const { term, definition } = req.body || {};
    const v = await get('SELECT id FROM vocab_terms WHERE id = ? AND course_id = ?', [vid, req.courseId]);
    if (!v || !term || !term.trim()) return res.redirect('/courses/' + req.courseId + '/vocab');
    await run('UPDATE vocab_terms SET term = ?, definition = ? WHERE id = ?', [term.trim(), (definition || '').trim() || null, vid]);
    res.redirect('/courses/' + req.courseId + '/vocab#vocab-' + vid);
});

router.post('/courses/:courseId/vocab/:vid/delete', requireCourseOwner, async (req, res) => {
    const vid = parseInt(req.params.vid);
    const v = await get('SELECT id FROM vocab_terms WHERE id = ? AND course_id = ?', [vid, req.courseId]);
    if (v) await run('DELETE FROM vocab_terms WHERE id = ?', [vid]);
    res.redirect('/courses/' + req.courseId + '/vocab');
});

router.get('/courses/:courseId/questions', requireCourseOwner, async (req, res) => {
    const units = await all('SELECT id, name, sort_order FROM units WHERE course_id = ? ORDER BY sort_order, id', [req.courseId]);
    res.render('teacher/question-generator', {
        user: req.session.user,
        course: req.course,
        units,
        generatorRoundCount: config.questionGeneratorRoundCount,
        promptLimits: {
            maxFileBytes: config.promptFileMaxBytes,
            maxTotalBytes: config.promptFilesTotalMaxBytes,
            maxWords: config.promptContextMaxWords,
            maxFiles: config.promptFilesMaxCount
        }
    });
});

router.post('/courses/:courseId/prompts/upload', requireCourseOwner, (req, res, next) => {
    promptUpload.single('file')(req, res, (err) => {
        if (err) {
            const msg = err.code === 'LIMIT_FILE_SIZE'
                ? 'File exceeds the ' + formatBytes(config.promptFileMaxBytes) + ' size limit.'
                : (err.message || 'Upload failed');
            return res.status(400).json({ error: msg });
        }
        next();
    });
}, async (req, res) => {
    try {
        if (!req.file || !req.file.buffer) {
            return res.status(400).json({ error: 'No file uploaded.' });
        }
        const originalName = req.file.originalname || 'file';
        if (!isAllowedFilename(originalName)) {
            return res.status(400).json({ error: 'Unsupported file type. Allowed: txt, md, csv, pdf, docx.' });
        }
        if (req.file.size > config.promptFileMaxBytes) {
            return res.status(400).json({
                error: 'File exceeds the ' + formatBytes(config.promptFileMaxBytes) + ' size limit.'
            });
        }
        ensureUploadDir();
        let extractedText;
        try {
            extractedText = await extractTextFromBuffer(req.file.buffer, originalName);
        } catch (err) {
            return res.status(400).json({ error: err.message || 'Could not read file text.' });
        }
        const contentHash = hashBuffer(req.file.buffer);
        const wordCount = countWords(extractedText);
        const storedName = writeUploadedFile({
            buffer: req.file.buffer,
            contentHash,
            originalName,
            extractedText
        });
        res.json({
            contentHash,
            originalName,
            storedName,
            mimeType: req.file.mimetype || null,
            byteSize: req.file.size,
            wordCount
        });
    } catch (err) {
        console.error('Prompt file upload error:', err);
        res.status(500).json({ error: err.message || 'Upload failed' });
    }
});

router.post('/courses/:courseId/prompts/save', requireCourseOwner, async (req, res) => {
    try {
        const promptText = normalizePromptText(
            (req.body && (req.body.promptText != null ? req.body.promptText : req.body.additionalContext)) || ''
        );
        const files = normalizePromptFilesFromBody(req.body && req.body.files);
        if (!promptText && files.length === 0) {
            return res.status(400).json({ error: 'Nothing to save.' });
        }
        const limits = validateComboLimits({ promptText, files });
        if (!limits.ok) return res.status(400).json({ error: limits.error });
        const userId = req.session.userId;
        if (!userId) return res.status(401).json({ error: 'Not authenticated' });
        const saved = await upsertGenerationPrompt({
            courseId: req.courseId,
            userId,
            promptText,
            files,
            pin: true
        });
        res.json({ id: saved.id, contentHash: saved.contentHash, pinned: true });
    } catch (err) {
        console.error('Prompt save error:', err);
        res.status(500).json({ error: err.message || 'Save failed' });
    }
});

router.get('/courses/:courseId/prompts', requireCourseOwner, async (req, res) => {
    try {
        const rows = await all(
            `SELECT id, prompt_text, last_used_at, created_at
             FROM generation_prompts
             WHERE course_id = ? AND pinned = 1
             ORDER BY last_used_at DESC
             LIMIT 50`,
            [req.courseId]
        );
        const result = [];
        for (const row of rows) {
            const files = await all(
                'SELECT id, original_name, word_count, byte_size FROM generation_prompt_files WHERE prompt_id = ?',
                [row.id]
            );
            const preview = (row.prompt_text || '').slice(0, 80);
            result.push({
                id: row.id,
                promptPreview: preview + ((row.prompt_text || '').length > 80 ? '…' : ''),
                promptText: row.prompt_text || '',
                fileNames: files.map((f) => f.original_name),
                lastUsedAt: row.last_used_at,
                createdAt: row.created_at
            });
        }
        res.json(result);
    } catch (err) {
        console.error('Prompt list error:', err);
        res.status(500).json({ error: err.message || 'List failed' });
    }
});

router.post('/courses/:courseId/prompts/improve', requireCourseOwner, questionGenerateLimiter, async (req, res) => {
    try {
        const promptText = String((req.body && req.body.promptText) || '').trim();
        const hasFiles = !!(req.body && req.body.hasFiles);
        if (!promptText) return res.status(400).json({ error: 'Prompt text is required.' });
        const improved = await improvePromptText(promptText, { hasFiles });
        res.json({ promptText: improved });
    } catch (err) {
        console.error('Prompt improve error:', err);
        res.status(500).json({ error: err.message || 'Improve failed' });
    }
});

router.get('/courses/:courseId/prompts/:promptId', requireCourseOwner, async (req, res) => {
    try {
        const promptId = parseInt(req.params.promptId, 10);
        if (!promptId) return res.status(400).json({ error: 'Invalid prompt id' });
        const row = await get(
            'SELECT id, prompt_text, pinned FROM generation_prompts WHERE id = ? AND course_id = ?',
            [promptId, req.courseId]
        );
        if (!row) return res.status(404).json({ error: 'Prompt not found' });
        await touchPrompt(promptId);
        const files = await all(
            `SELECT original_name AS originalName, stored_name AS storedName, mime_type AS mimeType,
                    byte_size AS byteSize, word_count AS wordCount, content_hash AS contentHash
             FROM generation_prompt_files WHERE prompt_id = ?`,
            [promptId]
        );
        res.json({
            id: row.id,
            promptText: row.prompt_text || '',
            pinned: !!row.pinned,
            files
        });
    } catch (err) {
        console.error('Prompt load error:', err);
        res.status(500).json({ error: err.message || 'Load failed' });
    }
});

router.get('/courses/:courseId/generator/tasks', requireCourseOwner, async (req, res) => {
    const unitIdParam = req.query.unitId;
    // Count ALL questions for this task (no per-question quality column required)
    const goodCountSubquery = '(SELECT COUNT(*) FROM questions q WHERE q.task_id = t.id)';
    const goodCountExpr = goodCountSubquery + ' AS good_count';
    if (unitIdParam === 'all' || !unitIdParam) {
        const tasks = await all(
            'SELECT t.id, t.name, t.target, t.description, ' + goodCountExpr + ' FROM tasks t WHERE t.course_id = ? ORDER BY t.sort_order, t.id',
            [req.courseId]
        );
        return res.json(tasks.map(t => ({ ...t, good_count: Number(t.good_count) || 0 })));
    }
    const unitId = parseInt(unitIdParam, 10);
    if (!unitId) return res.json([]);
    const tasks = await all(
        'SELECT t.id, t.name, t.target, t.description, ' + goodCountExpr + ' FROM unit_tasks ut JOIN tasks t ON ut.task_id = t.id WHERE ut.unit_id = ? AND t.course_id = ? ORDER BY ut.sort_order, t.id',
        [unitId, req.courseId]
    );
    res.json(tasks.map(t => ({ ...t, good_count: Number(t.good_count) || 0 })));
});

router.post('/courses/:courseId/questions/generate', requireCourseOwner, questionGenerateLimiter, async (req, res) => {
    const taskId = parseInt(req.body && req.body.taskId, 10);
    if (!taskId) return res.status(400).json({ error: 'taskId required' });
    const task = await get('SELECT id, name, target, description FROM tasks WHERE id = ? AND course_id = ?', [taskId, req.courseId]);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    const exampleRows = await all(
        'SELECT prompt, correct_answer, correct_index, answers, quality, quality_reason FROM questions WHERE task_id = ? AND quality IN (\'good\', \'bad\') ORDER BY RANDOM() LIMIT 20',
        [taskId]
    );
    const parsedExamples = exampleRows.map(r => ({
        ...r,
        answers: typeof r.answers === 'string' ? JSON.parse(r.answers || '[]') : r.answers
    }));
    const goodExamples = parsedExamples.filter(r => r.quality === 'good');
    const badExamples = parsedExamples.filter(r => r.quality === 'bad');
    try {
        const promptText = normalizePromptText(
            (req.body && (req.body.promptText != null
                ? req.body.promptText
                : req.body.additionalContext)) || ''
        );
        const files = normalizePromptFilesFromBody(req.body && req.body.files);
        const limits = validateComboLimits({ promptText, files });
        if (!limits.ok) return res.status(400).json({ error: limits.error });

        const userId = req.session.userId;
        if (userId && (promptText || files.length)) {
            await upsertGenerationPrompt({
                courseId: req.courseId,
                userId,
                promptText,
                files,
                pin: false
            });
        }

        const generateQuestions = require('../lib/question-generator').generateQuestions;
        const additionalContext = buildAdditionalContext(promptText, files);
        const questions = await generateQuestions({
            task: { name: task.name, target: task.target, description: task.description },
            goodExamples,
            badExamples,
            count: config.questionGeneratorRoundCount,
            additionalContext
        });
        res.json(questions);
    } catch (err) {
        console.error('Question generate error:', err);
        res.status(500).json({ error: err.message || 'Generation failed' });
    }
});

router.get('/courses/:courseId/quizzes', requireCourseOwner, async (req, res) => {
    const quizzes = await all('SELECT id, name, sort_order, created_at FROM quizzes WHERE course_id = ? ORDER BY sort_order, id', [req.courseId]);
    res.render('teacher/quiz-list', { user: req.session.user, course: req.course, quizzes });
});

router.get('/courses/:courseId/quizzes/new', requireCourseOwner, (req, res) => {
    res.render('teacher/quiz-form', { user: req.session.user, course: req.course, quiz: null });
});

router.post('/courses/:courseId/quizzes', requireCourseOwner, async (req, res) => {
    const { name } = req.body || {};
    if (!name || !name.trim()) return res.redirect('/courses/' + req.courseId + '/quizzes/new');
    const maxOrder = await get('SELECT COALESCE(MAX(sort_order), -1) + 1 as n FROM quizzes WHERE course_id = ?', [req.courseId]);
    await run('INSERT INTO quizzes (course_id, name, sort_order) VALUES (?, ?, ?)', [req.courseId, name.trim(), maxOrder.n]);
    const row = await get('SELECT id FROM quizzes ORDER BY id DESC LIMIT 1');
    res.redirect('/courses/' + req.courseId + '/quizzes/' + row.id + '/edit');
});

router.get('/courses/:courseId/quizzes/:qid/edit', requireCourseOwner, async (req, res) => {
    const quizId = parseInt(req.params.qid);
    const quiz = await get('SELECT id, name FROM quizzes WHERE id = ? AND course_id = ?', [quizId, req.courseId]);
    if (!quiz) return res.redirect('/courses/' + req.courseId + '/quizzes');
    const quizQuestions = await all(
        `SELECT qq.id, qq.question_id, qq.sort_order, q.prompt
         FROM quiz_questions qq
         JOIN questions q ON qq.question_id = q.id
         JOIN tasks t ON q.task_id = t.id
         WHERE qq.quiz_id = ? AND t.course_id = ?
         ORDER BY qq.sort_order`,
        [quizId, req.courseId]
    );
    const units = await all('SELECT id, name FROM units WHERE course_id = ? ORDER BY sort_order', [req.courseId]);
    const tasks = await all('SELECT id, name FROM tasks WHERE course_id = ? ORDER BY sort_order, id', [req.courseId]);
    res.render('teacher/quiz-edit', { user: req.session.user, course: req.course, quiz, quizQuestions, units, tasks });
});

router.get('/courses/:courseId/quizzes/:qid/preview', requireCourseOwner, async (req, res) => {
    const quizId = parseInt(req.params.qid);
    const quiz = await get('SELECT id, name FROM quizzes WHERE id = ? AND course_id = ?', [quizId, req.courseId]);
    if (!quiz) return res.redirect('/courses/' + req.courseId + '/quizzes');
    const resolveQuizToQuestions = require('../lib/quiz-resolve').resolveQuizToQuestions;
    const questions = await resolveQuizToQuestions(req.courseId, quizId);
    res.render('teacher/quiz-preview', { user: req.session.user, course: req.course, quiz, questions });
});

router.get('/courses/:courseId/quizzes/:qid/export', requireCourseOwner, async (req, res) => {
    const quizId = parseInt(req.params.qid);
    const quiz = await get('SELECT id, name FROM quizzes WHERE id = ? AND course_id = ?', [quizId, req.courseId]);
    if (!quiz) return res.redirect('/courses/' + req.courseId + '/quizzes');
    const { resolveQuizToQuestions } = require('../lib/quiz-resolve');
    const questions = (await resolveQuizToQuestions(req.courseId, quizId)).map(stripQuestionMarkdown);
    if (!questions.length) {
        return res.redirect('/courses/' + req.courseId + '/quizzes/' + quizId + '/edit');
    }
    const { createQtiZip } = require('../lib/qti-export');
    const zipBuffer = await createQtiZip(questions, quiz.name);
    const filename = 'quiz_' + quizId + '_' + (quiz.name || 'export').replace(/[^a-zA-Z0-9_-]/g, '_') + '.zip';
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
    res.send(zipBuffer);
});

router.get('/courses/:courseId/quizzes/:qid/export-kahoot', requireCourseOwner, async (req, res) => {
    const quizId = parseInt(req.params.qid);
    const quiz = await get('SELECT id, name FROM quizzes WHERE id = ? AND course_id = ?', [quizId, req.courseId]);
    if (!quiz) return res.redirect('/courses/' + req.courseId + '/quizzes');
    const { resolveQuizToQuestions } = require('../lib/quiz-resolve');
    const questions = (await resolveQuizToQuestions(req.courseId, quizId)).map(stripQuestionMarkdown);
    if (!questions.length) {
        return res.redirect('/courses/' + req.courseId + '/quizzes/' + quizId + '/edit');
    }

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Kahoot Quiz');

    sheet.addRow([
        'Question',
        'Answer 1',
        'Answer 2',
        'Answer 3',
        'Answer 4',
        'Correct answer',
        'Time limit (sec)'
    ]);

    questions.forEach((q) => {
        const answers = q.answers || [];
        const correctIndex = typeof q.correctIndex === 'number' ? q.correctIndex : 0;
        const row = [
            q.prompt || '',
            answers[0] || '',
            answers[1] || '',
            answers[2] || '',
            answers[3] || '',
            String(correctIndex + 1),
            q.time || 30
        ];
        sheet.addRow(row);
    });

    const filename = 'kahoot_' + quizId + '_' + (quiz.name || 'export').replace(/[^a-zA-Z0-9_-]/g, '_') + '.xlsx';
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
    await workbook.xlsx.write(res);
    res.end();
});

router.get('/courses/:courseId/quizzes/:qid/export-gimkit', requireCourseOwner, async (req, res) => {
    const quizId = parseInt(req.params.qid);
    const quiz = await get('SELECT id, name FROM quizzes WHERE id = ? AND course_id = ?', [quizId, req.courseId]);
    if (!quiz) return res.redirect('/courses/' + req.courseId + '/quizzes');
    const { resolveQuizToQuestions } = require('../lib/quiz-resolve');
    const questions = (await resolveQuizToQuestions(req.courseId, quizId)).map(stripQuestionMarkdown);
    if (!questions.length) {
        return res.redirect('/courses/' + req.courseId + '/quizzes/' + quizId + '/edit');
    }

    const lines = [];
    lines.push('Gimkit Spreadsheet Import Template,,,,');
    lines.push('Question,Correct Answer,Incorrect Answer 1,Incorrect Answer 2,Incorrect Answer 3');

    questions.forEach((q) => {
        const answers = q.answers || [];
        const correctIndex = typeof q.correctIndex === 'number' ? q.correctIndex : 0;
        const correct = answers[correctIndex] || '';
        const incorrect = answers.filter((_, idx) => idx !== correctIndex);

        const row = [
            (q.prompt || '').replace(/"/g, '""'),
            (correct || '').replace(/"/g, '""'),
            (incorrect[0] || '').replace(/"/g, '""'),
            (incorrect[1] || '').replace(/"/g, '""'),
            (incorrect[2] || '').replace(/"/g, '""')
        ];

        lines.push(row.map((cell) => `"${cell}"`).join(','));
    });

    const csv = lines.join('\r\n');
    const filename = 'gimkit_' + quizId + '_' + (quiz.name || 'export').replace(/[^a-zA-Z0-9_-]/g, '_') + '.csv';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
    res.send(csv);
});

router.get('/courses/:courseId/quizzes/:qid/export-blooket', requireCourseOwner, async (req, res) => {
    const quizId = parseInt(req.params.qid);
    const quiz = await get('SELECT id, name FROM quizzes WHERE id = ? AND course_id = ?', [quizId, req.courseId]);
    if (!quiz) return res.redirect('/courses/' + req.courseId + '/quizzes');
    const { resolveQuizToQuestions } = require('../lib/quiz-resolve');
    const questions = (await resolveQuizToQuestions(req.courseId, quizId)).map(stripQuestionMarkdown);
    if (!questions.length) {
        return res.redirect('/courses/' + req.courseId + '/quizzes/' + quizId + '/edit');
    }

    // Load the working Blooket template CSV so we exactly match its structure
    const templatePath = path.join(__dirname, '..', 'context', 'Blooket_Working.csv');
    let headerLines = [];
    let columnCount = 8;

    function parseCsvLine(line) {
        const result = [];
        let current = '';
        let inQuotes = false;
        for (let i = 0; i < line.length; i++) {
            const ch = line[i];
            if (ch === '"') {
                if (inQuotes && line[i + 1] === '"') {
                    current += '"';
                    i++;
                } else {
                    inQuotes = !inQuotes;
                }
            } else if (ch === ',' && !inQuotes) {
                result.push(current);
                current = '';
            } else {
                current += ch;
            }
        }
        result.push(current);
        return result;
    }

    try {
        const raw = fs.readFileSync(templatePath, 'utf8');
        const templateLines = raw.split(/\r?\n/);
        // Find the first data row (starts with a question number like "1,")
        const dataStartIdx = templateLines.findIndex((l) => /^[0-9]+,/.test(l.trim()));
        if (dataStartIdx === -1) {
            headerLines = ['Question #,Question Text,Answer 1,Answer 2,Answer 3 (Optional),Answer 4 (Optional),Time Limit (sec),Correct Answer(s)'];
            columnCount = 8;
        } else {
            headerLines = templateLines.slice(0, dataStartIdx);
            const sampleDataLine = templateLines[dataStartIdx] || '';
            const sampleFields = sampleDataLine ? parseCsvLine(sampleDataLine) : [];
            columnCount = sampleFields.length || 8;
        }
    } catch (e) {
        // Fallback: minimal header if template not found
        headerLines = ['Question #,Question Text,Answer 1,Answer 2,Answer 3 (Optional),Answer 4 (Optional),Time Limit (sec),Correct Answer(s)'];
        columnCount = 8;
    }

    const lines = [...headerLines];

    function csvCell(val) {
        const s = String(val == null ? '' : val);
        const needsQuotes = /[",\r\n]/.test(s);
        const escaped = s.replace(/"/g, '""');
        return needsQuotes ? `"${escaped}"` : escaped;
    }

    questions.forEach((q, idx) => {
        const answers = q.answers || [];
        const correctIndex = typeof q.correctIndex === 'number' ? q.correctIndex : 0;
        const correctValue = String(correctIndex + 1);

        const baseCells = [];
        baseCells[0] = String(idx + 1); // Question #
        baseCells[1] = q.prompt || ''; // Question Text
        baseCells[2] = answers[0] || '';
        baseCells[3] = answers[1] || '';
        baseCells[4] = answers[2] || '';
        baseCells[5] = answers[3] || '';
        baseCells[6] = String(q.time || 30);
        baseCells[7] = correctValue;

        // Pad out to match the template's number of columns
        const rowCells = [];
        for (let i = 0; i < columnCount; i++) {
            rowCells[i] = csvCell(baseCells[i] || '');
        }

        lines.push(rowCells.join(','));
    });

    const csv = lines.join('\r\n');
    const filename = 'blooket_' + quizId + '_' + (quiz.name || 'export').replace(/[^a-zA-Z0-9_-]/g, '_') + '.csv';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
    res.send(csv);
});

router.post('/courses/:courseId/quizzes/:qid', requireCourseOwner, async (req, res) => {
    const quizId = parseInt(req.params.qid);
    const { name, from } = req.body || {};
    const q = await get('SELECT id FROM quizzes WHERE id = ? AND course_id = ?', [quizId, req.courseId]);
    if (!q || !name || !name.trim()) return res.redirect('/courses/' + req.courseId + '/quizzes');
    await run('UPDATE quizzes SET name = ? WHERE id = ?', [name.trim(), quizId]);
    if (from === 'list') {
        res.redirect('/courses/' + req.courseId + '/quizzes#quiz-' + quizId);
    } else {
        res.redirect('/courses/' + req.courseId + '/quizzes/' + quizId + '/edit');
    }
});

router.post('/courses/:courseId/quizzes/:qid/items/:itemId/delete', requireCourseOwner, async (req, res) => {
    const quizId = parseInt(req.params.qid);
    const itemId = parseInt(req.params.itemId);
    const row = await get('SELECT qq.id FROM quiz_questions qq JOIN quizzes q ON qq.quiz_id = q.id WHERE qq.id = ? AND q.course_id = ?', [itemId, req.courseId]);
    if (row) await run('DELETE FROM quiz_questions WHERE id = ?', [itemId]);
    res.redirect('/courses/' + req.courseId + '/quizzes/' + quizId + '/edit');
});

router.post('/courses/:courseId/quizzes/:qid/delete', requireCourseOwner, async (req, res) => {
    const quizId = parseInt(req.params.qid);
    const q = await get('SELECT id FROM quizzes WHERE id = ? AND course_id = ?', [quizId, req.courseId]);
    if (q) await run('DELETE FROM quizzes WHERE id = ?', [quizId]);
    res.redirect('/courses/' + req.courseId + '/quizzes');
});

router.get('/classes', requireLogin, async (req, res) => {
    const userId = req.session.userId;
    const token = req.session.token || {};
    const formbarId = token.id != null ? token.id : token.sub;

    try {
        await syncClassesForUser(userId, formbarId);
        const rows = await all(
            `SELECT c.id, c.name, c.sort_order, c.formbar_class_id, c.focused_course_id, cm.role, cm.is_active
             FROM classes c
             JOIN class_members cm ON cm.class_id = c.id
             WHERE cm.user_id = ?
               AND (cm.is_active = 1 OR cm.role = 'teacher')
             ORDER BY c.sort_order, c.name`,
            [userId]
        );

        const classIds = [...new Set(rows.map(r => r.id))];
        let coursesByClass = {};
        let quizzesByClass = {};
        let studentCounts = {};
        let studentAssignedByClass = {};

        if (classIds.length) {
            const placeholders = classIds.map(() => '?').join(',');

            const courseRows = await all(
                `SELECT cc.class_id, cc.course_id, co.name
                 FROM class_courses cc
                 JOIN courses co ON cc.course_id = co.id
                 WHERE cc.class_id IN (${placeholders})
                 ORDER BY cc.class_id, co.sort_order, co.id`,
                classIds
            );
            courseRows.forEach(r => {
                if (!coursesByClass[r.class_id]) coursesByClass[r.class_id] = [];
                coursesByClass[r.class_id].push({ id: r.course_id, name: r.name });
            });

            const quizRows = await all(
                `SELECT cq.class_id, q.name
                 FROM class_quizzes cq
                 JOIN quizzes q ON cq.quiz_id = q.id
                 WHERE cq.class_id IN (${placeholders})`,
                classIds
            );
            quizRows.forEach(r => {
                if (!quizzesByClass[r.class_id]) quizzesByClass[r.class_id] = [];
                quizzesByClass[r.class_id].push(r.name);
            });

            const memberRows = await all(
                `SELECT class_id, COUNT(*) as studentCount
                 FROM class_members
                 WHERE class_id IN (${placeholders}) AND role = 'student' AND is_active = 1
                 GROUP BY class_id`,
                classIds
            );
            memberRows.forEach(r => {
                studentCounts[r.class_id] = r.studentCount;
            });

            // For student views, precompute assigned quizzes with best attempts per class
            const studentClassIds = rows.filter(r => r.role !== 'teacher').map(r => r.id);
            if (studentClassIds.length) {
                const placeholders2 = studentClassIds.map(() => '?').join(',');
                const assignedRows = await all(
                    `SELECT cq.class_id, cq.id, cq.title_override,
                            q.id as quiz_id, q.name as quiz_name,
                            c.id as course_id, c.name as course_name,
                            (
                                SELECT id FROM quiz_attempts qa
                                WHERE qa.user_id = ? AND qa.class_id = cq.class_id AND qa.quiz_id = cq.quiz_id
                                ORDER BY qa.score DESC, qa.completed_at DESC, qa.id DESC
                                LIMIT 1
                            ) as best_attempt_id,
                            (
                                SELECT score FROM quiz_attempts qa
                                WHERE qa.user_id = ? AND qa.class_id = cq.class_id AND qa.quiz_id = cq.quiz_id
                                ORDER BY qa.score DESC, qa.completed_at DESC, qa.id DESC
                                LIMIT 1
                            ) as best_score
                     FROM class_quizzes cq
                     JOIN quizzes q ON cq.quiz_id = q.id
                     JOIN courses c ON q.course_id = c.id
                     WHERE cq.class_id IN (${placeholders2})
                     ORDER BY cq.class_id, cq.assigned_at DESC, q.id`,
                    [userId, userId, ...studentClassIds]
                );
                assignedRows.forEach(r => {
                    if (!studentAssignedByClass[r.class_id]) studentAssignedByClass[r.class_id] = [];
                    studentAssignedByClass[r.class_id].push(r);
                });
            }
        }

        const enriched = rows.map(r => {
            const classCourses = coursesByClass[r.id] || [];
            const focusedCourse = r.focused_course_id != null
                ? classCourses.find(co => Number(co.id) === Number(r.focused_course_id)) || null
                : null;
            return {
                ...r,
                isActive: r.is_active !== 0,
                courses: classCourses,
                focusedCourse,
                focused_course_id: focusedCourse ? focusedCourse.id : null,
                quizzes: quizzesByClass[r.id] || [],
                studentCount: studentCounts[r.id] || 0,
                studentAssignedQuizzes: studentAssignedByClass[r.id] || []
            };
        });

        const classesTeach = enriched.filter(r => r.role === 'teacher');
        const classesStudent = enriched.filter(r => r.role !== 'teacher');
        res.render('classes/index', {
            user: req.session.user,
            classesTeach,
            classesStudent
        });
    } catch (err) {
        console.error('Error loading classes:', err.message);
        res.status(500).send('Failed to load classes');
    }
});

async function requireClassTeacher(req, res, next) {
    const classId = parseInt(req.params.classId);
    const userId = req.session.userId;
    const row = await get(
        'SELECT class_id FROM class_members WHERE class_id = ? AND user_id = ? AND role = ?',
        [classId, userId, 'teacher']
    );
    if (!row) return res.redirect('/classes');
    next();
}

async function requireClassMember(req, res, next) {
    const classId = parseInt(req.params.classId);
    const userId = req.session.userId;
    const row = await get(
        "SELECT class_id FROM class_members WHERE class_id = ? AND user_id = ? AND (is_active = 1 OR role = 'teacher')",
        [classId, userId]
    );
    if (!row) return res.redirect('/classes');
    next();
}

router.get('/classes/:classId', requireLogin, requireClassTeacher, async (req, res) => {
    const classId = parseInt(req.params.classId);
    const userId = req.session.userId;
    const classItem = await get('SELECT id, name, formbar_class_id FROM classes WHERE id = ?', [classId]);
    if (!classItem) return res.redirect('/classes');

    const teacherMembership = await get(
        "SELECT is_active FROM class_members WHERE class_id = ? AND user_id = ? AND role = 'teacher'",
        [classId, userId]
    );
    const isArchivedClass = teacherMembership ? teacherMembership.is_active === 0 : false;

    let rosterSyncError = null;
    if (classItem.formbar_class_id) {
        const syncResult = await syncClassStudents(classId, classItem.formbar_class_id, {
            // Teacher Bearer has class manage rights; server API_KEY often does not.
            bearerToken: req.session.formbarToken
        });
        if (!syncResult.synced) {
            rosterSyncError = syncResult.error || 'Could not sync class roster from Formbar.';
            console.warn('[Classes] Roster sync failed for class', classId, rosterSyncError);
        }
    }

    const courses = await all(
        'SELECT id, name FROM courses WHERE owner_id = ? ORDER BY sort_order, id',
        [userId]
    );
    const assignedCourses = await all(
        "SELECT course_id, COALESCE(mastery_intensity, 'standard') as mastery_intensity FROM class_courses WHERE class_id = ?",
        [classId]
    );
    const assignedCourseIds = new Set(assignedCourses.map(r => r.course_id));
    const masteryIntensityByCourse = {};
    assignedCourses.forEach(r => {
        masteryIntensityByCourse[r.course_id] = (r.mastery_intensity || 'standard').toLowerCase();
    });

    const quizzes = await all(
        `SELECT q.id, q.name, q.course_id
         FROM quizzes q
         JOIN courses c ON q.course_id = c.id
         WHERE c.owner_id = ?
         ORDER BY q.course_id, q.sort_order, q.id`,
        [userId]
    );
    const assignedQuizzes = await all(
        'SELECT quiz_id FROM class_quizzes WHERE class_id = ?',
        [classId]
    );
    const assignedQuizIds = new Set(assignedQuizzes.map(r => r.quiz_id));

    // Build per-student mastery overview for this class across all assigned courses
    const students = await all(
        `SELECT u.id, u.username, u.formbar_id, cm.is_active
         FROM class_members cm
         JOIN users u ON u.id = cm.user_id
         WHERE cm.class_id = ? AND cm.role = 'student'
         ORDER BY cm.is_active DESC, u.username COLLATE NOCASE`,
        [classId]
    );

    let studentMastery = [];
    if (students.length && assignedCourseIds.size > 0) {
        const courseIds = Array.from(assignedCourseIds);
        const studentIds = students.map(s => s.id);

        const coursePlaceholders = courseIds.map(() => '?').join(',');
        const studentPlaceholders = studentIds.map(() => '?').join(',');

        // Precompute total task counts per course so overall mastery can
        // be based on all tasks, not just those with mastery records.
        const allTasks = await all(
            `SELECT id, course_id
             FROM tasks
             WHERE course_id IN (${coursePlaceholders})
             ORDER BY course_id, sort_order, id`,
            courseIds
        );
        const tasksByCourse = {};
        (allTasks || []).forEach(r => {
            if (!tasksByCourse[r.course_id]) tasksByCourse[r.course_id] = 0;
            tasksByCourse[r.course_id] += 1;
        });

        // Map course_id -> name for display
        const courseMeta = {};
        (courses || []).forEach(c => {
            if (assignedCourseIds.has(c.id)) {
                courseMeta[c.id] = { id: c.id, name: c.name };
            }
        });

        const masteryRows = await all(
            `SELECT tm.user_id, tm.course_id, tm.task_id, tm.mastery,
                    t.name as task_name, u.id as unit_id, u.name as unit_name,
                    u.sort_order as unit_order, t.sort_order as task_order
             FROM task_mastery tm
             JOIN tasks t ON tm.task_id = t.id
             LEFT JOIN unit_tasks ut ON ut.task_id = t.id
             LEFT JOIN units u ON ut.unit_id = u.id
             WHERE tm.course_id IN (${coursePlaceholders})
               AND tm.user_id IN (${studentPlaceholders})
             ORDER BY tm.user_id, tm.course_id, unit_order, unit_id, task_order, t.id`,
            [...courseIds, ...studentIds]
        );

        const byStudent = {};
        (masteryRows || []).forEach(r => {
            if (!byStudent[r.user_id]) {
                byStudent[r.user_id] = {
                    courses: {}
                };
            }
            const s = byStudent[r.user_id];
            if (!s.courses[r.course_id]) {
                s.courses[r.course_id] = {
                    id: r.course_id,
                    name: (courseMeta[r.course_id] && courseMeta[r.course_id].name) || ('Course ' + r.course_id),
                    units: {},
                    totalMastery: 0,
                    masteryCount: 0
                };
            }
            const c = s.courses[r.course_id];
            const unitId = r.unit_id || 0;
            const unitName = r.unit_name || 'Ungrouped';
            if (!c.units[unitId]) {
                c.units[unitId] = {
                    id: r.unit_id,
                    name: unitName,
                    tasks: []
                };
            }
            const u = c.units[unitId];
            const m = typeof r.mastery === 'number' ? r.mastery : 0;
            u.tasks.push({
                taskId: r.task_id,
                taskName: r.task_name,
                mastery: m,
                attempts: null,
                taskOrder: r.task_order
            });
            c.totalMastery += m;
            c.masteryCount += 1;
        });

        studentMastery = students.map(st => {
            const s = byStudent[st.id];
            const coursesForStudent = [];
            let totalMasteryAll = 0;
            let totalTasksAll = 0;

            if (s && s.courses) {
                Object.values(s.courses).forEach(c => {
                    const courseTaskCount = tasksByCourse[c.id] || c.masteryCount || 0;
                    const courseOverall =
                        c.totalMastery > 0 && courseTaskCount > 0
                            ? c.totalMastery / courseTaskCount
                            : 0;
                    coursesForStudent.push({
                        id: c.id,
                        name: c.name,
                        overallMastery: courseOverall,
                        units: Object.values(c.units)
                    });
                    totalMasteryAll += c.totalMastery;
                    totalTasksAll += courseTaskCount;
                });
            }

            const overall =
                totalTasksAll > 0 && totalMasteryAll > 0
                    ? totalMasteryAll / totalTasksAll
                    : 0;

            return {
                id: st.id,
                name: st.username,
                overallMastery: overall,
                courses: coursesForStudent,
                formbarId: st.formbar_id,
                isActive: st.is_active !== 0
            };
        });
    } else {
        studentMastery = students.map(st => ({
            id: st.id,
            name: st.username,
            overallMastery: 0,
            courses: [],
            formbarId: st.formbar_id,
            isActive: st.is_active !== 0
        }));
    }

    res.render('classes/manage', {
        user: req.session.user,
        classItem,
        isArchivedClass,
        courses,
        assignedCourseIds,
        masteryIntensityByCourse,
        quizzes,
        assignedQuizIds,
        rosterSyncError,
        studentMastery
    });
});

router.post('/classes/:classId/courses', requireLogin, requireClassTeacher, async (req, res) => {
    const classId = parseInt(req.params.classId);
    const userId = req.session.userId;
    const { course_id, action, mastery_intensity } = req.body || {};
    const courseId = parseInt(course_id);
    if (!courseId) return res.redirect('/classes/' + classId);

    const owns = await get('SELECT id FROM courses WHERE id = ? AND owner_id = ?', [courseId, userId]);
    if (!owns) return res.redirect('/classes/' + classId);

    if (action === 'assign') {
        await run(
            "INSERT OR IGNORE INTO class_courses (class_id, course_id, assigned_by, mastery_intensity) VALUES (?, ?, ?, 'standard')",
            [classId, courseId, userId]
        );
    } else if (action === 'set-intensity') {
        const allowed = new Set(['relaxed', 'standard', 'intense']);
        const intensity = allowed.has((mastery_intensity || '').toLowerCase())
            ? mastery_intensity.toLowerCase()
            : 'standard';
        await run(
            'UPDATE class_courses SET mastery_intensity = ? WHERE class_id = ? AND course_id = ?',
            [intensity, classId, courseId]
        );
    } else if (action === 'unassign') {
        // When a course is removed from a class, clear any mastery
        // for members in that class for that course.
        try {
            const memberRows = await all(
                'SELECT user_id FROM class_members WHERE class_id = ?',
                [classId]
            );
            const memberIds = (memberRows || []).map(r => r.user_id);
            if (memberIds.length) {
                const placeholders = memberIds.map(() => '?').join(',');
                await run(
                    `DELETE FROM task_mastery
                     WHERE course_id = ?
                       AND user_id IN (${placeholders})`,
                    [courseId, ...memberIds]
                );
            }
        } catch (err) {
            console.error('Error cleaning up task_mastery when unassigning course', { classId, courseId, err: err.message });
        }
        await run('DELETE FROM class_courses WHERE class_id = ? AND course_id = ?', [classId, courseId]);
        await run('UPDATE classes SET focused_course_id = NULL WHERE id = ? AND focused_course_id = ?', [classId, courseId]);
    }
    res.redirect('/classes/' + classId);
});

router.post('/classes/:classId/focused-course', requireLogin, requireClassTeacher, async (req, res) => {
    const classId = parseInt(req.params.classId, 10);
    const rawCourseId = req.body && req.body.focused_course_id;
    const isClear = rawCourseId == null || String(rawCourseId).trim() === '';

    if (isClear) {
        await run('UPDATE classes SET focused_course_id = NULL WHERE id = ?', [classId]);
    } else {
        const courseId = parseInt(rawCourseId, 10);
        if (Number.isFinite(courseId) && courseId > 0) {
            const assigned = await get(
                'SELECT course_id FROM class_courses WHERE class_id = ? AND course_id = ?',
                [classId, courseId]
            );
            if (assigned) {
                await run('UPDATE classes SET focused_course_id = ? WHERE id = ?', [courseId, classId]);
            }
        }
    }

    res.redirect('/classes#class-' + classId);
});

router.post('/classes/:classId/quizzes', requireLogin, requireClassTeacher, async (req, res) => {
    const classId = parseInt(req.params.classId);
    const userId = req.session.userId;
    const { quiz_id, action } = req.body || {};
    const quizId = parseInt(quiz_id);
    if (!quizId) return res.redirect('/classes/' + classId);

    const owns = await get(
        'SELECT q.id FROM quizzes q JOIN courses c ON q.course_id = c.id WHERE q.id = ? AND c.owner_id = ?',
        [quizId, userId]
    );
    if (!owns) return res.redirect('/classes/' + classId);

    if (action === 'assign') {
        await run(
            'INSERT OR IGNORE INTO class_quizzes (class_id, quiz_id, assigned_by) VALUES (?, ?, ?)',
            [classId, quizId, userId]
        );
    } else if (action === 'unassign') {
        await run('DELETE FROM class_quizzes WHERE class_id = ? AND quiz_id = ?', [classId, quizId]);
    }
    res.redirect('/classes/' + classId);
});

router.get('/classes/:classId/quizzes/:quizId/take', requireLogin, requireClassMember, async (req, res) => {
    const classId = parseInt(req.params.classId);
    const quizId = parseInt(req.params.quizId);
    const userId = req.session.userId;

    const classItem = await get('SELECT id, name FROM classes WHERE id = ?', [classId]);
    if (!classItem) return res.redirect('/classes');

    const assigned = await get(
        'SELECT cq.id, cq.quiz_id, q.course_id FROM class_quizzes cq JOIN quizzes q ON cq.quiz_id = q.id WHERE cq.class_id = ? AND cq.quiz_id = ?',
        [classId, quizId]
    );
    if (!assigned) return res.redirect('/classes');

    const attempt = await getOrCreateActiveAttempt(userId, classId, quizId, assigned.course_id);
    res.redirect('/classes/' + classId + '/quizzes/' + quizId + '/take/1?attemptId=' + attempt.id);
});

router.get('/classes/:classId/quizzes/:quizId/take/:index', requireLogin, requireClassMember, async (req, res) => {
    const classId = parseInt(req.params.classId);
    const quizId = parseInt(req.params.quizId);
    const index = Math.max(1, parseInt(req.params.index) || 1);
    const userId = req.session.userId;
    const attemptId = parseInt(req.query.attemptId);

    const classItem = await get('SELECT id, name FROM classes WHERE id = ?', [classId]);
    if (!classItem) return res.redirect('/classes');

    const attempt = await get(
        'SELECT * FROM quiz_attempts WHERE id = ? AND user_id = ? AND class_id = ? AND quiz_id = ?',
        [attemptId, userId, classId, quizId]
    );
    if (!attempt || attempt.completed_at) {
        return res.redirect('/classes');
    }

    const quiz = await get('SELECT id, name FROM quizzes WHERE id = ?', [quizId]);
    const questions = await getAttemptQuestions(attempt.id);
    if (!questions.length || index > questions.length) {
        return res.redirect('/classes/' + classId + '/quizzes/' + quizId + '/take/1?attemptId=' + attempt.id);
    }
    const q = questions[index - 1];
    const questionDots = questions.map((row, i) => ({
        index: i + 1,
        answered: row.chosenIndex != null
    }));

    res.render('quiz/take', {
        user: req.session.user,
        classItem,
        quiz,
        attempt,
        question: q,
        index,
        total: questions.length,
        questionDots
    });
});

router.post('/classes/:classId/quizzes/:quizId/take/:index', requireLogin, requireClassMember, async (req, res) => {
    const classId = parseInt(req.params.classId);
    const quizId = parseInt(req.params.quizId);
    const index = Math.max(1, parseInt(req.params.index) || 1);
    const userId = req.session.userId;
    const attemptId = parseInt(req.body.attemptId);
    const { chosen_index, nav } = req.body || {};

    const attempt = await get(
        'SELECT * FROM quiz_attempts WHERE id = ? AND user_id = ? AND class_id = ? AND quiz_id = ?',
        [attemptId, userId, classId, quizId]
    );
    if (!attempt || attempt.completed_at) {
        return res.redirect('/classes');
    }

    const questions = await getAttemptQuestions(attempt.id);
    if (!questions.length || index > questions.length) {
        return res.redirect('/classes/' + classId + '/quizzes/' + quizId + '/take/1?attemptId=' + attempt.id);
    }
    const q = questions[index - 1];

    if (chosen_index !== undefined && chosen_index !== null && chosen_index !== '') {
        const ci = parseInt(chosen_index);
        if (!Number.isNaN(ci)) {
            await run(
                'UPDATE quiz_attempt_answers SET chosen_index = ? WHERE id = ?',
                [ci, q.answerRowId]
            );
        }
    }

    if (nav === 'prev') {
        const prevIndex = Math.max(1, index - 1);
        return res.redirect('/classes/' + classId + '/quizzes/' + quizId + '/take/' + prevIndex + '?attemptId=' + attempt.id);
    }
    if (nav === 'next') {
        const nextIndex = Math.min(questions.length, index + 1);
        return res.redirect('/classes/' + classId + '/quizzes/' + quizId + '/take/' + nextIndex + '?attemptId=' + attempt.id);
    }
    if (nav === 'submit') {
        return res.redirect('/classes/' + classId + '/quizzes/' + quizId + '/submit?attemptId=' + attempt.id);
    }

    res.redirect('/classes/' + classId + '/quizzes/' + quizId + '/take/' + index + '?attemptId=' + attempt.id);
});

router.get('/classes/:classId/quizzes/:quizId/submit', requireLogin, requireClassMember, async (req, res) => {
    const classId = parseInt(req.params.classId);
    const quizId = parseInt(req.params.quizId);
    const userId = req.session.userId;
    const attemptId = parseInt(req.query.attemptId);

    const attempt = await get(
        'SELECT * FROM quiz_attempts WHERE id = ? AND user_id = ? AND class_id = ? AND quiz_id = ?',
        [attemptId, userId, classId, quizId]
    );
    if (!attempt || attempt.completed_at) {
        return res.redirect('/classes');
    }

    const graded = await gradeAttempt(attempt.id);
    if (!graded) return res.redirect('/classes');
    res.redirect('/classes/' + classId + '/quizzes/' + quizId + '/results/' + attempt.id);
});

router.get('/classes/:classId/quizzes/:quizId/results/:attemptId', requireLogin, requireClassMember, async (req, res) => {
    const classId = parseInt(req.params.classId);
    const quizId = parseInt(req.params.quizId);
    const attemptId = parseInt(req.params.attemptId);
    const userId = req.session.userId;

    const classItem = await get('SELECT id, name FROM classes WHERE id = ?', [classId]);
    if (!classItem) return res.redirect('/classes');

    const attempt = await get(
        'SELECT * FROM quiz_attempts WHERE id = ? AND user_id = ? AND class_id = ? AND quiz_id = ?',
        [attemptId, userId, classId, quizId]
    );
    if (!attempt || !attempt.completed_at) {
        return res.redirect('/classes');
    }

    const quizRow = await get(
        'SELECT q.id, q.name, q.course_id, c.name AS course_name FROM quizzes q JOIN courses c ON q.course_id = c.id WHERE q.id = ?',
        [quizId]
    );
    if (!quizRow) return res.redirect('/classes');
    const quiz = { id: quizRow.id, name: quizRow.name };
    const course = { id: quizRow.course_id, name: quizRow.course_name };
    const answerRows = await all(
        `SELECT qaa.id, qaa.question_id, qaa.chosen_index, qaa.is_correct,
                q.prompt, q.answers
         FROM quiz_attempt_answers qaa
         JOIN questions q ON qaa.question_id = q.id
         WHERE qaa.attempt_id = ?
         ORDER BY qaa.id`,
        [attempt.id]
    );

    const answers = (answerRows || []).map(r => ({
        ...r,
        answers: typeof r.answers === 'string' ? JSON.parse(r.answers) : r.answers
    }));

    const statsRows = await all(
        'SELECT task_id, unit_id, is_correct FROM quiz_attempt_answers WHERE attempt_id = ?',
        [attempt.id]
    );
    const taskStats = {};
    const unitStats = {};
    (statsRows || []).forEach(a => {
        const isCorrect = !!a.is_correct;
        const tId = a.task_id;
        const uId = a.unit_id;
        if (tId != null) {
            if (!taskStats[tId]) taskStats[tId] = { total: 0, missed: 0 };
            taskStats[tId].total += 1;
            if (!isCorrect) taskStats[tId].missed += 1;
        }
        if (uId != null) {
            if (!unitStats[uId]) unitStats[uId] = { total: 0, missed: 0 };
            unitStats[uId].total += 1;
            if (!isCorrect) unitStats[uId].missed += 1;
        }
    });
    const breakdown = await getBreakdown(taskStats, unitStats);

    res.render('quiz/results', {
        user: req.session.user,
        classItem,
        quiz,
        attempt,
        answers,
        breakdown,
        course
    });
});

router.get(
    '/classes/:classId/quizzes/:quizId/results/:attemptId/coach',
    requireLogin,
    requireClassMember,
    async (req, res) => {
        const classId = parseInt(req.params.classId);
        const quizId = parseInt(req.params.quizId);
        const attemptId = parseInt(req.params.attemptId);
        const userId = req.session.userId;

        const classItem = await get('SELECT id, name FROM classes WHERE id = ?', [classId]);
        if (!classItem) return res.redirect('/classes');

        const attempt = await get(
            'SELECT * FROM quiz_attempts WHERE id = ? AND user_id = ? AND class_id = ? AND quiz_id = ?',
            [attemptId, userId, classId, quizId]
        );
        if (!attempt || !attempt.completed_at) {
            return res.redirect('/classes');
        }

        const quizRow = await get(
            'SELECT q.id, q.name, q.course_id, c.name AS course_name FROM quizzes q JOIN courses c ON q.course_id = c.id WHERE q.id = ?',
            [quizId]
        );
        if (!quizRow) return res.redirect('/classes');
        const quiz = { id: quizRow.id, name: quizRow.name };
        const course = { id: quizRow.course_id, name: quizRow.course_name };

        const context = await getCoachContext(attempt.id);
        if (!context) {
            return res.render('quiz/coach', {
                user: req.session.user,
                classItem,
                quiz,
                attempt,
                course,
                plan: 'There is not enough data from this attempt for the AI coach to provide suggestions.'
            });
        }

        // Prefer course from context if available, otherwise fall back
        const effectiveCourse = context.course || course || null;
        const plan = await getImprovementPlan({
            course: effectiveCourse,
            units: context.units || [],
            tasks: context.tasks || [],
            missedQuestions: context.missedQuestions || []
        });

        res.render('quiz/coach', {
            user: req.session.user,
            classItem,
            quiz,
            attempt,
            course: effectiveCourse,
            plan
        });
    }
);

router.get('/classes/:classId/mastery', requireLogin, requireClassTeacher, async (req, res) => {
    const classId = parseInt(req.params.classId);
    const classItem = await get('SELECT id, name FROM classes WHERE id = ?', [classId]);
    if (!classItem) return res.redirect('/classes');

    const students = await all(
        'SELECT user_id FROM class_members WHERE class_id = ? AND role = ?',
        [classId, 'student']
    );
    if (!students.length) {
        return res.render('mastery/teacher', {
            user: req.session.user,
            classItem,
            units: []
        });
    }
    const studentIds = students.map(s => s.user_id);

    const courseRows = await all(
        `SELECT DISTINCT cc.course_id, co.name
         FROM class_courses cc
         JOIN courses co ON cc.course_id = co.id
         WHERE cc.class_id = ?`,
        [classId]
    );
    if (!courseRows.length) {
        return res.render('mastery/teacher', {
            user: req.session.user,
            classItem,
            units: []
        });
    }

    const courseId = courseRows[0].course_id;

    const masteryRows = await all(
        `SELECT tm.task_id, tm.mastery,
                t.name as task_name, u.id as unit_id, u.name as unit_name, u.sort_order as unit_order, t.sort_order as task_order
         FROM task_mastery tm
         JOIN tasks t ON tm.task_id = t.id
         LEFT JOIN unit_tasks ut ON ut.task_id = t.id
         LEFT JOIN units u ON ut.unit_id = u.id
         WHERE tm.course_id = ? AND tm.user_id IN (` + studentIds.map(() => '?').join(',') + `)
         ORDER BY unit_order, unit_id, task_order, t.id`,
        [courseId, ...studentIds]
    );

    const byTask = {};
    masteryRows.forEach(r => {
        if (!byTask[r.task_id]) {
            byTask[r.task_id] = {
                taskId: r.task_id,
                taskName: r.task_name,
                unitId: r.unit_id,
                unitName: r.unit_name || 'Ungrouped',
                totalMastery: 0,
                minMastery: null,
                maxMastery: null,
                count: 0
            };
        }
        const t = byTask[r.task_id];
        const m = r.mastery || 0;
        t.totalMastery += m;
        t.minMastery = t.minMastery == null ? m : Math.min(t.minMastery, m);
        t.maxMastery = t.maxMastery == null ? m : Math.max(t.maxMastery, m);
        t.count += 1;
    });

    const units = {};
    let classMasterySum = 0;
    let classMasteryCount = 0;
    Object.values(byTask).forEach(t => {
        const uid = t.unitId || 0;
        if (!units[uid]) {
            units[uid] = {
                id: t.unitId,
                name: t.unitName || 'Ungrouped',
                tasks: []
            };
        }
        units[uid].tasks.push({
            taskId: t.taskId,
            taskName: t.taskName,
            avgMastery: t.count ? t.totalMastery / t.count : 0,
            minMastery: t.minMastery || 0,
            maxMastery: t.maxMastery || 0,
            studentCount: t.count
        });
        if (t.count > 0) {
            classMasterySum += t.totalMastery / t.count;
            classMasteryCount += 1;
        }
    });

    res.render('mastery/teacher', {
        user: req.session.user,
        classItem,
        units: Object.values(units),
        overallMastery: classMasteryCount > 0 ? classMasterySum / classMasteryCount : 0
    });
});

module.exports = router;
