const { get, all, run } = require('./db');
const config = require('./config');
const { getMasteryWindow } = require('./quiz-attempts');

async function getTasksWithMastery(userId, courseId) {
    const units = await all(
        'SELECT id, name, sort_order FROM units WHERE course_id = ? ORDER BY sort_order, id',
        [courseId]
    );
    const unitIds = units.map(u => u.id);
    if (!unitIds.length) return [];

    const unitOrderIndex = new Map();
    units.forEach((u, idx) => unitOrderIndex.set(u.id, idx));

    const placeholders = unitIds.map(() => '?').join(',');
    const tasks = await all(
        `SELECT t.id, t.name, t.sort_order, ut.unit_id, ut.sort_order as unit_task_order
         FROM tasks t
         JOIN unit_tasks ut ON ut.task_id = t.id
         WHERE ut.unit_id IN (${placeholders})
         ORDER BY ut.unit_id, t.sort_order, t.id`,
        unitIds
    );

    if (!tasks.length) return [];

    const taskIds = tasks.map(t => t.id);
    const tmPlaceholders = taskIds.map(() => '?').join(',');
    const masteryRows = await all(
        `SELECT task_id, mastery
         FROM task_mastery
         WHERE user_id = ? AND course_id = ? AND task_id IN (${tmPlaceholders})`,
        [userId, courseId, ...taskIds]
    );
    const masteryByTask = {};
    masteryRows.forEach(r => {
        masteryByTask[r.task_id] = r.mastery;
    });

    const mapped = tasks.map(t => ({
        id: t.id,
        name: t.name,
        unitId: t.unit_id,
        unitOrder: unitOrderIndex.has(t.unit_id) ? unitOrderIndex.get(t.unit_id) : 0,
        taskSortOrder: t.sort_order,
        mastery: masteryByTask[t.id] != null ? masteryByTask[t.id] : 0
    }));

    mapped.sort((a, b) =>
        a.unitOrder - b.unitOrder ||
        (a.taskSortOrder != null ? a.taskSortOrder : 0) - (b.taskSortOrder != null ? b.taskSortOrder : 0) ||
        a.id - b.id
    );

    return mapped;
}

async function sampleQuestionsFromEligibleTasks(eligibleTasks, desiredCount) {
    if (!eligibleTasks.length) return [];

    // Pre-fetch eligible non-bad questions per task so we don't allocate slots to empty tasks
    const taskPools = [];
    for (const t of eligibleTasks) {
        const qs = await all(
            "SELECT id FROM questions WHERE task_id = ? AND COALESCE(quality, '') != 'bad' ORDER BY id",
            [t.id]
        );
        if (qs.length) {
            taskPools.push({ task: t, pool: qs.map(q => q.id) });
        }
    }
    if (!taskPools.length) return [];

    // Weight tasks by (1 - mastery)
    const weights = [];
    let totalWeight = 0;
    taskPools.forEach((entry, idx) => {
        const m = entry.task.mastery || 0;
        let w = 1 - m;
        if (w < 0) w = 0;
        weights[idx] = w;
        totalWeight += w;
    });

    if (totalWeight === 0) {
        // All tasks fully mastered; allow equal weighting as a simple review strategy
        weights.fill(1);
        totalWeight = weights.length;
    }

    // Ideal real-valued allocation
    const baseCounts = [];
    const remainders = [];
    let allocated = 0;
    for (let i = 0; i < taskPools.length; i++) {
        const ideal = (desiredCount * weights[i]) / totalWeight;
        const base = Math.floor(ideal);
        baseCounts[i] = base;
        remainders[i] = ideal - base;
        allocated += base;
    }

    // Distribute remaining questions using largest remainder
    let remaining = desiredCount - allocated;
    while (remaining > 0) {
        let bestIdx = -1;
        let bestRem = -1;
        for (let i = 0; i < remainders.length; i++) {
            if (remainders[i] > bestRem) {
                bestRem = remainders[i];
                bestIdx = i;
            }
        }
        if (bestIdx === -1 || bestRem <= 0) break;
        baseCounts[bestIdx] += 1;
        remainders[bestIdx] = 0;
        remaining -= 1;
    }

    // Sample questions per task without replacement
    const pickedQuestionIds = [];
    for (let i = 0; i < taskPools.length; i++) {
        const needed = baseCounts[i];
        if (needed <= 0) continue;
        const pool = taskPools[i].pool.slice();
        if (pool.length <= needed) {
            pickedQuestionIds.push(...pool);
        } else {
            for (let k = 0; k < needed; k++) {
                const idx = Math.floor(Math.random() * pool.length);
                pickedQuestionIds.push(pool[idx]);
                pool.splice(idx, 1);
            }
        }
    }

    // Shuffle questions so they are not grouped strictly by task order
    for (let i = pickedQuestionIds.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [pickedQuestionIds[i], pickedQuestionIds[j]] = [pickedQuestionIds[j], pickedQuestionIds[i]];
    }

    return pickedQuestionIds.slice(0, desiredCount);
}

function selectGatedTasksForUnit(unitTasks) {
    if (!unitTasks.length) return [];
    const sorted = unitTasks.slice().sort((a, b) => {
        const sa = (a.taskSortOrder != null ? a.taskSortOrder : 0);
        const sb = (b.taskSortOrder != null ? b.taskSortOrder : 0);
        return sa - sb || a.id - b.id;
    });

    const allZeroMastery = sorted.every(t => !t.mastery || t.mastery === 0);
    if (allZeroMastery) {
        return [sorted[0]];
    }

    const gatedTasks = [];
    for (let i = 0; i < sorted.length; i++) {
        const t = sorted[i];
        const m = t.mastery || 0;
        // Skip tasks at 100% mastery
        if (m >= 1) continue;
        // If this is not the first task and previous task is below 0.5 mastery, skip this and subsequent tasks
        if (i > 0) {
            const prevM = sorted[i - 1].mastery || 0;
            if (prevM < 0.5) {
                break;
            }
        }
        gatedTasks.push(t);
    }

    // If all tasks in the unit are at 100% mastery, allow equal-weight review across the unit
    if (!gatedTasks.length && sorted.every(t => (t.mastery || 0) >= 1)) {
        return sorted;
    }

    return gatedTasks;
}

async function pickProgressQuestions(userId, courseId, count) {
    const desiredCount = count || 20;
    const tasks = await getTasksWithMastery(userId, courseId);
    if (!tasks.length) return [];

    // Group tasks by unit preserving unit sort_order
    const unitsMap = new Map();
    for (const t of tasks) {
        if (!unitsMap.has(t.unitId)) {
            unitsMap.set(t.unitId, []);
        }
        unitsMap.get(t.unitId).push(t);
    }
    const orderedUnitIds = Array.from(unitsMap.keys());

    // Special case: if all tasks across all units have mastery 0,
    // use only the first task in the first unit.
    const allZeroMastery = tasks.every(t => !t.mastery || t.mastery === 0);
    let eligibleTasks = [];

    if (allZeroMastery) {
        if (!orderedUnitIds.length) return [];
        const firstUnitId = orderedUnitIds[0];
        const unitTasks = (unitsMap.get(firstUnitId) || []).slice().sort((a, b) => {
            const sa = (a.taskSortOrder != null ? a.taskSortOrder : 0);
            const sb = (b.taskSortOrder != null ? b.taskSortOrder : 0);
            return sa - sb || a.id - b.id;
        });
        if (!unitTasks.length) return [];
        eligibleTasks = [unitTasks[0]];
    } else {
        // Find the frontier unit: first unit where not all tasks have mastery >= 0.9
        let frontierUnitId = null;
        for (const uid of orderedUnitIds) {
            const unitTasks = unitsMap.get(uid) || [];
            if (!unitTasks.length) continue;
            const allHigh = unitTasks.every(t => (t.mastery || 0) >= 0.9);
            if (!allHigh) {
                frontierUnitId = uid;
                break;
            }
        }

        // If all units are fully mastered (>= 0.9 for all tasks), pick from the last unit
        if (frontierUnitId == null) {
            if (!orderedUnitIds.length) return [];
            frontierUnitId = orderedUnitIds[orderedUnitIds.length - 1];
        }

        eligibleTasks = selectGatedTasksForUnit(unitsMap.get(frontierUnitId) || []);
    }

    return sampleQuestionsFromEligibleTasks(eligibleTasks, desiredCount);
}

async function pickProgressQuestionsForUnit(userId, courseId, unitId, count) {
    const desiredCount = count || 1;
    const tasks = await getTasksWithMastery(userId, courseId);
    const unitTasks = tasks.filter(t => Number(t.unitId) === Number(unitId));
    if (!unitTasks.length) return [];

    const eligibleTasks = selectGatedTasksForUnit(unitTasks);
    return sampleQuestionsFromEligibleTasks(eligibleTasks, desiredCount);
}

async function createProgressAttempt(userId, classId, courseId) {
    // Only relaxed intensity shortens progress tests; standard and intense stay at 10.
    // Intense still uses a 20-answer mastery window when grading.
    const masteryWindow = await getMasteryWindow(classId, courseId);
    const questionCount =
        masteryWindow === config.masteryWindowRelaxed
            ? config.masteryWindowRelaxed
            : config.progressTestQuestionCount;
    const questionIds = await pickProgressQuestions(userId, courseId, questionCount);
    if (!questionIds.length) {
        throw new Error('No questions available for progress test');
    }

    await run(
        'INSERT INTO quiz_attempts (user_id, class_id, quiz_id, total_questions, correct_questions, score, is_progress_quiz, metadata) VALUES (?, ?, ?, ?, 0, 0, 1, ?)',
        [userId, classId, 0, questionIds.length, JSON.stringify({ type: 'progress', courseId })]
    );
    const attempt = await get(
        'SELECT * FROM quiz_attempts WHERE user_id = ? AND class_id = ? AND is_progress_quiz = 1 ORDER BY id DESC LIMIT 1',
        [userId, classId]
    );
    if (!attempt) {
        throw new Error('Failed to create progress attempt');
    }

    for (const qid of questionIds) {
        const q = await get('SELECT id, task_id FROM questions WHERE id = ?', [qid]);
        if (!q) continue;
        let unitId = null;
        if (q.task_id != null) {
            const ut = await get(
                'SELECT unit_id FROM unit_tasks WHERE task_id = ? ORDER BY sort_order LIMIT 1',
                [q.task_id]
            );
            unitId = ut ? ut.unit_id : null;
        }
        await run(
            'INSERT INTO quiz_attempt_answers (attempt_id, question_id, task_id, unit_id) VALUES (?, ?, ?, ?)',
            [attempt.id, q.id, q.task_id || null, unitId]
        );
    }

    return attempt;
}

// Pick up to `count` questions for an "overall knowledge" test, sampling
// randomly across all *units* in the course as evenly as possible,
// regardless of mastery.
async function pickOverallQuestions(courseId, count) {
    const desiredCount = count || config.overallTestQuestionCount;
    const rows = await all(
        `SELECT q.id as question_id, q.task_id, ut.unit_id
         FROM questions q
         JOIN tasks t ON q.task_id = t.id
         LEFT JOIN unit_tasks ut ON ut.task_id = t.id
         WHERE t.course_id = ?
           AND COALESCE(q.quality, '') != 'bad'`,
        [courseId]
    );
    if (!rows.length) return [];

    // Group questions by unit (including null/"Ungrouped")
    const byUnit = new Map();
    rows.forEach(r => {
        const unitId = r.unit_id || 0; // 0 = Ungrouped
        if (!byUnit.has(unitId)) {
            byUnit.set(unitId, {
                unitId,
                pool: []
            });
        }
        byUnit.get(unitId).pool.push(r.question_id);
    });

    const units = Array.from(byUnit.values());
    if (!units.length) return [];

    // Shuffle question pools within each unit
    units.forEach(u => {
        for (let i = u.pool.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [u.pool[i], u.pool[j]] = [u.pool[j], u.pool[i]];
        }
    });

    // Round-robin pick across units to keep distribution roughly even
    const picked = [];
    let remaining = units.some(u => u.pool.length > 0);
    while (picked.length < desiredCount && remaining) {
        remaining = false;
        for (const u of units) {
            if (!u.pool.length) continue;
            picked.push(u.pool.pop());
            if (picked.length >= desiredCount) break;
            remaining = remaining || u.pool.length > 0;
        }
    }

    // Final shuffle so questions are not grouped strictly by unit
    for (let i = picked.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [picked[i], picked[j]] = [picked[j], picked[i]];
    }

    return picked.slice(0, desiredCount);
}

// Create an "overall knowledge" attempt that does NOT affect mastery.
async function createOverallAttempt(userId, classId, courseId) {
    const questionIds = await pickOverallQuestions(courseId, config.overallTestQuestionCount);
    if (!questionIds.length) {
        throw new Error('No questions available for overall knowledge test');
    }

    await run(
        'INSERT INTO quiz_attempts (user_id, class_id, quiz_id, total_questions, correct_questions, score, is_progress_quiz, metadata) VALUES (?, ?, ?, ?, 0, 0, 0, ?)',
        [userId, classId, 0, questionIds.length, JSON.stringify({ type: 'overall', courseId })]
    );
    const attempt = await get(
        'SELECT * FROM quiz_attempts WHERE user_id = ? AND class_id = ? AND is_progress_quiz = 0 AND json_extract(metadata, \'$.type\') = \'overall\' ORDER BY id DESC LIMIT 1',
        [userId, classId]
    );
    if (!attempt) {
        throw new Error('Failed to create overall knowledge attempt');
    }

    for (const qid of questionIds) {
        const q = await get('SELECT id, task_id FROM questions WHERE id = ?', [qid]);
        if (!q) continue;
        let unitId = null;
        if (q.task_id != null) {
            const ut = await get(
                'SELECT unit_id FROM unit_tasks WHERE task_id = ? ORDER BY sort_order LIMIT 1',
                [q.task_id]
            );
            unitId = ut ? ut.unit_id : null;
        }
        await run(
            'INSERT INTO quiz_attempt_answers (attempt_id, question_id, task_id, unit_id) VALUES (?, ?, ?, ?)',
            [attempt.id, q.id, q.task_id || null, unitId]
        );
    }

    return attempt;
}

module.exports = {
    getTasksWithMastery,
    pickProgressQuestions,
    pickProgressQuestionsForUnit,
    createProgressAttempt,
    pickOverallQuestions,
    createOverallAttempt
};

