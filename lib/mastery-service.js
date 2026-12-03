const { get, all, run } = require('./db');
const { pickProgressQuestions, pickProgressQuestionsForUnit } = require('./progress-quiz');
const { gradeAttempt } = require('./quiz-attempts');
const {
    fetchActiveClassForUser,
    fetchFormbarUser,
    syncClassesForUser
} = require('./formbar-classes');
const { findOrCreateLocalUser } = require('./formbar-auth');

function createHttpError(status, message) {
    const err = new Error(message);
    err.status = status;
    return err;
}

async function resolveClassRowFromParam(classParam) {
    if (classParam == null || classParam === '') return null;
    const n = parseInt(classParam, 10);
    if (!Number.isFinite(n) || n <= 0) return null;
    return (
        (await get('SELECT id, formbar_class_id, name, sort_order, focused_course_id FROM classes WHERE formbar_class_id = ?', [n])) ||
        (await get('SELECT id, formbar_class_id, name, sort_order, focused_course_id FROM classes WHERE id = ?', [n]))
    );
}

async function ensureStudentUser(studentParam, fallbackUserId = null) {
    let user = null;
    if (studentParam != null && studentParam !== '') {
        const n = parseInt(studentParam, 10);
        if (!Number.isFinite(n) || n <= 0) {
            throw createHttpError(400, 'Valid student id required');
        }
        user =
            (await get('SELECT id, username, formbar_id FROM users WHERE formbar_id = ?', [n])) ||
            (await get('SELECT id, username, formbar_id FROM users WHERE id = ?', [n]));

        if (!user) {
            const fbUser = await fetchFormbarUser(n);
            if (!fbUser) {
                throw createHttpError(404, 'Student not found');
            }
            user = await findOrCreateLocalUser(fbUser.id, fbUser.username);
            if (user && user.formbar_id != null) {
                await syncClassesForUser(user.id, user.formbar_id);
            }
        }
    } else if (fallbackUserId != null) {
        user = await get('SELECT id, username, formbar_id FROM users WHERE id = ?', [fallbackUserId]);
    }

    if (!user) {
        throw createHttpError(404, 'Student not found');
    }

    // If the student has a formbar_id but no synced student class memberships yet, sync once from Formbar
    if (user.formbar_id != null) {
        const existingMembership = await get(
            "SELECT class_id FROM class_members WHERE user_id = ? AND role = 'student' LIMIT 1",
            [user.id]
        );
        if (!existingMembership) {
            await syncClassesForUser(user.id, user.formbar_id);
        }
    }

    return user;
}

async function getCourseMasterySummary(userId, courseId) {
    const rows = await all(
        `SELECT DISTINCT t.id as task_id, COALESCE(tm.mastery, 0) as mastery
         FROM tasks t
         LEFT JOIN task_mastery tm
                ON tm.task_id = t.id
               AND tm.user_id = ?
               AND tm.course_id = ?
         WHERE t.course_id = ?`,
        [userId, courseId, courseId]
    );

    const overallMastery = rows.length
        ? rows.reduce((sum, r) => sum + (Number(r.mastery) || 0), 0) / rows.length
        : 0;

    const eligibleRow = await get(
        `SELECT q.id
         FROM questions q
         JOIN tasks t ON q.task_id = t.id
         JOIN unit_tasks ut ON ut.task_id = t.id
         WHERE t.course_id = ?
           AND COALESCE(q.quality, '') != 'bad'
         LIMIT 1`,
        [courseId]
    );

    return {
        overallMastery,
        taskCount: rows.length,
        hasQuestions: !!eligibleRow
    };
}

async function getEnrolledStudentClasses(userId) {
    return await all(
        `SELECT c.id, c.formbar_class_id, c.name, c.sort_order, c.focused_course_id
         FROM classes c
         JOIN class_members cm ON cm.class_id = c.id
         WHERE cm.user_id = ? AND cm.role = 'student'
         ORDER BY c.sort_order, c.id`,
        [userId]
    );
}

async function getEnrolledCoursesForClass(classId) {
    return await all(
        `SELECT co.id, co.name, co.sort_order
         FROM courses co
         JOIN class_courses cc ON cc.course_id = co.id
         WHERE cc.class_id = ?
         ORDER BY co.sort_order, co.id`,
        [classId]
    );
}

async function pickLowestMasteryCourse(userId, courses) {
    let best = null;
    for (const course of courses) {
        const summary = await getCourseMasterySummary(userId, course.id);
        if (!summary.hasQuestions) continue;
        if (best == null || summary.overallMastery < best.overallMastery) {
            best = {
                course,
                overallMastery: summary.overallMastery
            };
        }
    }
    return best;
}

async function pickCourseForClass(userId, cls) {
    const courses = await getEnrolledCoursesForClass(cls.id);
    if (!courses.length) return null;

    if (cls.focused_course_id != null) {
        const focused = courses.find(c => Number(c.id) === Number(cls.focused_course_id));
        if (focused) {
            const summary = await getCourseMasterySummary(userId, focused.id);
            if (summary.hasQuestions) {
                return {
                    course: focused,
                    overallMastery: summary.overallMastery
                };
            }
        }
    }

    return await pickLowestMasteryCourse(userId, courses);
}

async function resolveClassForCourse(user, courseId, classParam) {
    if (classParam != null && classParam !== '') {
        const cls = await resolveClassRowFromParam(classParam);
        if (!cls) throw createHttpError(404, 'Class not found');

        const membership = await get(
            "SELECT class_id FROM class_members WHERE class_id = ? AND user_id = ? AND role = 'student'",
            [cls.id, user.id]
        );
        if (!membership) {
            throw createHttpError(403, 'Student is not enrolled in this class');
        }

        const assigned = await get(
            'SELECT course_id FROM class_courses WHERE class_id = ? AND course_id = ?',
            [cls.id, courseId]
        );
        if (!assigned) {
            throw createHttpError(403, 'Course is not assigned to this class');
        }
        return cls;
    }

    const matchingClasses = await all(
        `SELECT c.id, c.formbar_class_id, c.name, c.sort_order
         FROM classes c
         JOIN class_members cm ON cm.class_id = c.id
         JOIN class_courses cc ON cc.class_id = c.id
         WHERE cm.user_id = ? AND cm.role = 'student' AND cc.course_id = ?
         ORDER BY c.sort_order, c.id`,
        [user.id, courseId]
    );

    if (!matchingClasses.length) {
        throw createHttpError(403, 'Student is not enrolled in this course');
    }

    if (matchingClasses.length === 1) {
        return matchingClasses[0];
    }

    // Multiple enrolled classes share this course: prefer the student's active Formbar class
    if (user.formbar_id != null) {
        const activeFormbarClassId = await fetchActiveClassForUser(user.formbar_id);
        if (activeFormbarClassId != null) {
            const activeMatch = matchingClasses.find(
                c => Number(c.formbar_class_id) === Number(activeFormbarClassId)
            );
            if (activeMatch) return activeMatch;
        }
    }

    return matchingClasses[0];
}

async function resolveMasteryScope(user, { classParam, courseParam, unitParam } = {}) {
    const hasUnit = unitParam != null && unitParam !== '';
    const hasCourse = courseParam != null && courseParam !== '';
    const hasClass = classParam != null && classParam !== '';

    if (hasUnit) {
        const unitId = parseInt(unitParam, 10);
        if (!Number.isFinite(unitId) || unitId <= 0) {
            throw createHttpError(400, 'Valid unit id required');
        }
        const unit = await get('SELECT id, course_id, name FROM units WHERE id = ?', [unitId]);
        if (!unit) throw createHttpError(404, 'Unit not found');

        if (hasCourse) {
            const courseIdParam = parseInt(courseParam, 10);
            if (!Number.isFinite(courseIdParam) || courseIdParam !== unit.course_id) {
                throw createHttpError(400, 'Unit does not belong to the specified course');
            }
        }

        const course = await get('SELECT id, name FROM courses WHERE id = ?', [unit.course_id]);
        if (!course) throw createHttpError(404, 'Course not found');

        const cls = await resolveClassForCourse(user, course.id, hasClass ? classParam : null);
        return {
            level: 'unit',
            classId: cls.id,
            formbarClassId: cls.formbar_class_id,
            className: cls.name,
            courseId: course.id,
            courseName: course.name,
            unitId: unit.id,
            unitName: unit.name
        };
    }

    if (hasCourse) {
        const courseId = parseInt(courseParam, 10);
        if (!Number.isFinite(courseId) || courseId <= 0) {
            throw createHttpError(400, 'Valid course id required');
        }
        const course = await get('SELECT id, name FROM courses WHERE id = ?', [courseId]);
        if (!course) throw createHttpError(404, 'Course not found');

        const cls = await resolveClassForCourse(user, course.id, hasClass ? classParam : null);
        return {
            level: 'course',
            classId: cls.id,
            formbarClassId: cls.formbar_class_id,
            className: cls.name,
            courseId: course.id,
            courseName: course.name,
            unitId: null,
            unitName: null
        };
    }

    if (hasClass) {
        const cls = await resolveClassRowFromParam(classParam);
        if (!cls) throw createHttpError(404, 'Class not found');

        const membership = await get(
            "SELECT class_id FROM class_members WHERE class_id = ? AND user_id = ? AND role = 'student'",
            [cls.id, user.id]
        );
        if (!membership) {
            throw createHttpError(403, 'Student is not enrolled in this class');
        }

        const picked = await pickCourseForClass(user.id, cls);
        if (!picked) {
            throw createHttpError(404, 'No courses with eligible questions found in this class');
        }

        return {
            level: 'class',
            classId: cls.id,
            formbarClassId: cls.formbar_class_id,
            className: cls.name,
            courseId: picked.course.id,
            courseName: picked.course.name,
            unitId: null,
            unitName: null
        };
    }

    // All classes scope:
    // 1) Prefer the student's currently active Formbar class (its focused course if set, else lowest-mastery course).
    // 2) Otherwise pick the lowest-mastery course across all enrolled classes (respecting each class's focused course).
    const enrolledClasses = await getEnrolledStudentClasses(user.id);
    if (!enrolledClasses.length) {
        throw createHttpError(403, 'Student is not enrolled in any classes');
    }

    if (user.formbar_id != null) {
        const activeFormbarClassId = await fetchActiveClassForUser(user.formbar_id);
        if (activeFormbarClassId != null) {
            const activeClass = enrolledClasses.find(
                c => Number(c.formbar_class_id) === Number(activeFormbarClassId)
            );
            if (activeClass) {
                const pickedActive = await pickCourseForClass(user.id, activeClass);
                if (pickedActive) {
                    return {
                        level: 'all',
                        classId: activeClass.id,
                        formbarClassId: activeClass.formbar_class_id,
                        className: activeClass.name,
                        courseId: pickedActive.course.id,
                        courseName: pickedActive.course.name,
                        unitId: null,
                        unitName: null
                    };
                }
            }
        }
    }

    let bestOverall = null;
    for (const cls of enrolledClasses) {
        const picked = await pickCourseForClass(user.id, cls);
        if (!picked) continue;
        if (bestOverall == null || picked.overallMastery < bestOverall.overallMastery) {
            bestOverall = { cls, course: picked.course, overallMastery: picked.overallMastery };
        }
    }

    if (!bestOverall) {
        throw createHttpError(404, 'No courses with eligible questions found for this student');
    }

    return {
        level: 'all',
        classId: bestOverall.cls.id,
        formbarClassId: bestOverall.cls.formbar_class_id,
        className: bestOverall.cls.name,
        courseId: bestOverall.course.id,
        courseName: bestOverall.course.name,
        unitId: null,
        unitName: null
    };
}

async function loadQuestionRowsByIds(ids, unitIdHint = null) {
    if (!ids || !ids.length) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = await all(
        `SELECT q.id, q.prompt, q.correct_answer, q.correct_index, q.answers, q.ai, q.time,
                q.task_id, t.name as task_name,
                c.id as course_id, c.name as course_name
         FROM questions q
         JOIN tasks t ON q.task_id = t.id
         JOIN courses c ON t.course_id = c.id
         WHERE q.id IN (${placeholders})
           AND COALESCE(q.quality, '') != 'bad'`,
        ids
    );

    const byId = new Map(rows.map(r => [r.id, r]));
    const ordered = [];
    for (const id of ids) {
        const row = byId.get(id);
        if (!row) continue;

        let unit = null;
        if (unitIdHint != null) {
            unit = await get('SELECT id, name FROM units WHERE id = ?', [unitIdHint]);
        }
        if (!unit && row.task_id != null) {
            unit = await get(
                `SELECT u.id, u.name
                 FROM unit_tasks ut
                 JOIN units u ON u.id = ut.unit_id
                 WHERE ut.task_id = ?
                 ORDER BY u.sort_order, u.id, ut.sort_order
                 LIMIT 1`,
                [row.task_id]
            );
        }

        ordered.push({
            ...row,
            unit_id: unit ? unit.id : null,
            unit_name: unit ? unit.name : null
        });
    }
    return ordered;
}

function formatQuestionPayload(row, { includeAnswers = true } = {}) {
    const parsedAnswers = typeof row.answers === 'string' ? JSON.parse(row.answers) : row.answers;
    const hierarchy = {
        course: { id: row.course_id, name: row.course_name },
        task: { id: row.task_id, name: row.task_name }
    };
    if (row.unit_id != null) {
        hierarchy.unit = { id: row.unit_id, name: row.unit_name };
    }
    const q = {
        id: row.id,
        ai: row.ai != null ? !!row.ai : false,
        prompt: row.prompt,
        answers: parsedAnswers,
        time: row.time != null ? row.time : 30,
        hierarchy
    };
    if (includeAnswers) {
        q.correctAnswer = row.correct_answer;
        q.correctIndex = row.correct_index;
    }
    return q;
}

async function pickScopedMasteryQuestions(user, scope, count = 1) {
    const ids = scope.unitId != null
        ? await pickProgressQuestionsForUnit(user.id, scope.courseId, scope.unitId, count)
        : await pickProgressQuestions(user.id, scope.courseId, count);

    if (!ids.length) return [];
    return await loadQuestionRowsByIds(ids, scope.unitId);
}

async function createExternalMasteryAttempt(user, scope, questionRows, { sourceApp = null, issuedByUserId = null } = {}) {
    if (!questionRows || !questionRows.length) {
        throw createHttpError(404, 'No eligible questions available for this scope');
    }

    const metadata = {
        type: 'external',
        courseId: scope.courseId,
        unitId: scope.unitId || null,
        scopeLevel: scope.level,
        sourceApp: sourceApp || null,
        issuedByUserId: issuedByUserId || null
    };

    const insertRes = await run(
        'INSERT INTO quiz_attempts (user_id, class_id, quiz_id, total_questions, correct_questions, score, is_progress_quiz, metadata) VALUES (?, ?, 0, ?, 0, 0, 0, ?)',
        [user.id, scope.classId, questionRows.length, JSON.stringify(metadata)]
    );
    const attemptId = insertRes && insertRes.lastID;
    if (!attemptId) {
        throw createHttpError(500, 'Failed to create mastery attempt');
    }

    for (const q of questionRows) {
        await run(
            'INSERT INTO quiz_attempt_answers (attempt_id, question_id, task_id, unit_id) VALUES (?, ?, ?, ?)',
            [attemptId, q.id, q.task_id || null, q.unit_id || null]
        );
    }

    return {
        attemptId,
        student: {
            userId: user.id,
            formbarId: user.formbar_id,
            username: user.username
        },
        scope: {
            level: scope.level,
            classId: scope.classId,
            formbarClassId: scope.formbarClassId,
            className: scope.className,
            courseId: scope.courseId,
            courseName: scope.courseName,
            unitId: scope.unitId,
            unitName: scope.unitName
        },
        questions: questionRows.map(r => formatQuestionPayload(r, { includeAnswers: false }))
    };
}

function resolveChosenIndex(item, parsedAnswers) {
    if (item == null) return null;
    if (item.chosenIndex !== undefined && item.chosenIndex !== null && item.chosenIndex !== '') {
        const idx = parseInt(item.chosenIndex, 10);
        return Number.isFinite(idx) ? idx : null;
    }
    if (item.chosen_index !== undefined && item.chosen_index !== null && item.chosen_index !== '') {
        const idx = parseInt(item.chosen_index, 10);
        return Number.isFinite(idx) ? idx : null;
    }
    if (item.chosenAnswer !== undefined && item.chosenAnswer !== null && Array.isArray(parsedAnswers)) {
        const idx = parsedAnswers.indexOf(String(item.chosenAnswer));
        return idx >= 0 ? idx : -1;
    }
    return null;
}

async function gradeExternalMasteryAttempt(user, attemptId, submission = {}) {
    const id = parseInt(attemptId, 10);
    if (!Number.isFinite(id) || id <= 0) {
        throw createHttpError(400, 'Valid attemptId required');
    }

    const attempt = await get(
        "SELECT * FROM quiz_attempts WHERE id = ? AND is_progress_quiz = 0 AND json_extract(metadata, '$.type') = 'external'",
        [id]
    );
    if (!attempt) {
        throw createHttpError(404, 'Mastery attempt not found');
    }
    if (Number(attempt.user_id) !== Number(user.id)) {
        throw createHttpError(403, 'Attempt does not belong to this student');
    }
    if (attempt.completed_at != null) {
        throw createHttpError(409, 'Attempt has already been graded');
    }

    let meta = {};
    try {
        meta = attempt.metadata ? JSON.parse(attempt.metadata) : {};
    } catch (e) {
        meta = {};
    }
    const courseId = meta.courseId != null ? parseInt(meta.courseId, 10) : null;

    const answerRows = await all(
        `SELECT qaa.id as answer_row_id, qaa.question_id, qaa.task_id, qaa.unit_id,
                q.answers, q.correct_index, q.correct_answer
         FROM quiz_attempt_answers qaa
         JOIN questions q ON qaa.question_id = q.id
         WHERE qaa.attempt_id = ?
         ORDER BY qaa.id`,
        [attempt.id]
    );
    if (!answerRows.length) {
        throw createHttpError(404, 'Attempt has no questions');
    }

    // Build map of chosen indices from either `answers: [...]` or single-question fields
    const chosenByRowId = new Map();
    if (Array.isArray(submission.answers) && submission.answers.length > 0) {
        for (const ans of submission.answers) {
            const qId = parseInt(ans && (ans.questionId ?? ans.question_id), 10);
            const row = answerRows.find(r => r.question_id === qId);
            if (!row) continue;
            const parsedAnswers = typeof row.answers === 'string' ? JSON.parse(row.answers) : row.answers;
            const ci = resolveChosenIndex(ans, parsedAnswers);
            if (ci != null) {
                chosenByRowId.set(row.answer_row_id, ci);
            }
        }
    } else if (answerRows.length === 1) {
        const row = answerRows[0];
        const parsedAnswers = typeof row.answers === 'string' ? JSON.parse(row.answers) : row.answers;
        const ci = resolveChosenIndex(submission, parsedAnswers);
        if (ci != null) {
            chosenByRowId.set(row.answer_row_id, ci);
        }
    }

    if (chosenByRowId.size === 0) {
        throw createHttpError(400, 'Provide chosenIndex/chosenAnswer (single question) or answers array');
    }

    // Snapshot task mastery before grading
    const taskIds = Array.from(new Set(answerRows.map(r => r.task_id).filter(Boolean)));
    const beforeMastery = {};
    if (courseId && taskIds.length) {
        const placeholders = taskIds.map(() => '?').join(',');
        const beforeRows = await all(
            `SELECT task_id, mastery FROM task_mastery WHERE user_id = ? AND course_id = ? AND task_id IN (${placeholders})`,
            [user.id, courseId, ...taskIds]
        );
        taskIds.forEach(tid => { beforeMastery[tid] = 0; });
        beforeRows.forEach(r => { beforeMastery[r.task_id] = Number(r.mastery) || 0; });
    }

    // Persist submitted answers
    for (const [answerRowId, chosenIndex] of chosenByRowId.entries()) {
        await run(
            'UPDATE quiz_attempt_answers SET chosen_index = ? WHERE id = ?',
            [chosenIndex, answerRowId]
        );
    }

    // Grade attempt and update task_mastery using QuizBank's rolling window
    const graded = await gradeAttempt(attempt.id);
    if (!graded) {
        throw createHttpError(500, 'Failed to grade mastery attempt');
    }

    // Snapshot task mastery after grading
    const afterMastery = {};
    if (courseId && taskIds.length) {
        const placeholders = taskIds.map(() => '?').join(',');
        const afterRows = await all(
            `SELECT task_id, mastery FROM task_mastery WHERE user_id = ? AND course_id = ? AND task_id IN (${placeholders})`,
            [user.id, courseId, ...taskIds]
        );
        taskIds.forEach(tid => { afterMastery[tid] = 0; });
        afterRows.forEach(r => { afterMastery[r.task_id] = Number(r.mastery) || 0; });
    }

    const updatedAnswerRows = await all(
        `SELECT qaa.question_id, qaa.task_id, qaa.unit_id, qaa.chosen_index, qaa.is_correct,
                q.correct_index, q.correct_answer
         FROM quiz_attempt_answers qaa
         JOIN questions q ON qaa.question_id = q.id
         WHERE qaa.attempt_id = ?
         ORDER BY qaa.id`,
        [attempt.id]
    );

    const results = updatedAnswerRows.map(r => ({
        questionId: r.question_id,
        taskId: r.task_id,
        unitId: r.unit_id,
        chosenIndex: r.chosen_index,
        correct: !!r.is_correct,
        correctIndex: r.correct_index,
        correctAnswer: r.correct_answer,
        taskMastery: r.task_id != null
            ? {
                before: beforeMastery[r.task_id] != null ? beforeMastery[r.task_id] : 0,
                after: afterMastery[r.task_id] != null ? afterMastery[r.task_id] : 0
            }
            : null
    }));

    const courseSummary = courseId ? await getCourseMasterySummary(user.id, courseId) : null;

    const payload = {
        attemptId: attempt.id,
        student: {
            userId: user.id,
            formbarId: user.formbar_id,
            username: user.username
        },
        total: graded.total,
        correctCount: graded.correct,
        score: graded.score,
        courseMastery: courseSummary ? courseSummary.overallMastery : null,
        results
    };

    if (results.length === 1) {
        payload.correct = results[0].correct;
        payload.correctIndex = results[0].correctIndex;
        payload.correctAnswer = results[0].correctAnswer;
        payload.taskMastery = results[0].taskMastery;
    }

    return payload;
}

module.exports = {
    createHttpError,
    ensureStudentUser,
    getCourseMasterySummary,
    resolveMasteryScope,
    pickScopedMasteryQuestions,
    formatQuestionPayload,
    createExternalMasteryAttempt,
    gradeExternalMasteryAttempt
};
