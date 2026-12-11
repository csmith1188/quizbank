# AGENTS.md — QuizBank

AI-ingestible reference for the `quizbank` repository: purpose, architecture, capabilities, conventions, and mandatory post-change routines.

## 1. Project Purpose

QuizBank is a Node.js/Express classroom assessment platform integrated with **Formbar** (OAuth SSO, class rosters, and live polls).

- **Teachers** organize courses into tasks (learning targets), units, vocabulary, questions, and quizzes; import/export courses via Excel/CSV; export quizzes to QTI, Kahoot, Gimkit, and Blooket; generate and curate questions with OpenAI (including attached source documents and prompt improvement); assign courses/quizzes to Formbar classes; and monitor student mastery.
- **Students** view assigned Formbar classes, take assigned quizzes, run adaptive **Progress Tests** and **Overall Knowledge Tests**, inspect per-task mastery, and get **AI Coach** study plans.
- **External apps/scripts** consume questions, course metadata, mastery, on-the-fly AI question generation, and third-party mastery question issuance/grading through the `/api` JSON API.

## 2. Tech Stack & Runtime

- **Runtime**: Node.js (CommonJS `require`), Express 5 (`app.js`), EJS server-rendered views (`views/`).
- **Database**: SQLite3 (`sqlite3`) stored at `db/database.db` (configured in `lib/db.js` and `db/init-db.js`). Sessions use `express-session` + `connect-sqlite3` in `db/sessions.db`.
- **AI**: OpenAI Node SDK (`openai`, using `openai.responses.create`). Models are configured in `lib/config.js` via env vars (`QUESTION_MODEL`, `COACH_MODEL`, `IMPROVE_MODEL`).
- **File & Export Handling**: `multer` (uploads), `exceljs` (XLSX import/export & Kahoot export), `mammoth` (`.docx` extraction), `pdf-parse` (`.pdf` extraction), `archiver` + `lib/qti-export.js` (QTI zip).
- **Scripts** (`package.json`):
  - `npm start` — runs `node app.js`
  - `npm run init-db` — applies `db/init.sql` to `db/database.db`
  - `npm run migrate` — runs `init-db.js` and all `db/migrate-*.js` scripts in sorted order
  - `npm run retime-questiondb` — recomputes question time limits in DB (`lib/retime_questiondb.js`)
  - Note: `npm test` is a placeholder and not configured.

## 3. Repository Structure

```text
app.js                    # Express entrypoint, Formbar OAuth /login, session & middleware wiring, hourly prompt cleanup
lib/
  config.js               # Centralized env-backed configuration (rate limits, mastery windows, test counts, AI models, upload limits)
  db.js                   # SQLite connection (db/database.db) + Promise helpers: run, get, all
  formbar-http.js         # Formbar RC client/API URLs, X-Anonymous-Client-Id + 428 retry, formbarFetch/formbarAxios
  formbar-auth.js         # Formbar API key + OAuth token verification (/api/v1/user/me), findOrCreateLocalUser, apiAuthentication, getAuthenticatedUserId
  formbar-classes.js      # Fetch/sync Formbar classes (updating names & soft-archiving via class_members.is_active), class rosters (syncClassStudents via teacher Bearer then API_KEY, paginated /class/:id/students), users (fetchFormbarUser), and active class (fetchActiveClassForUser)
  formbar-polls.js        # Push random/selected questions as live Formbar polls
  mastery-service.js      # Third-party mastery scope resolution, external attempt creation, and one-time grading with task_mastery updates
  question-generator.js   # OpenAI question generation using task target/description, good/bad examples, additional context
  prompt-improver.js      # OpenAI helper to refine teacher generation instructions
  prompt-context.js       # Content-addressed prompt & file storage (uploads/generation-prompts/), word/byte validation, hourly cleanup
  prompt-file-text.js     # Plain text extraction from .txt, .md, .csv, .text, .pdf, .docx + word counting
  ai-coach.js             # OpenAI personalized study plan generator for mastery & test results
  progress-quiz.js        # Mastery-weighted question selection (pickProgressQuestions, pickProgressQuestionsForUnit) & overall test selection
  quiz-attempts.js        # Quiz/test attempt lifecycle, grading, and task_mastery updates (includes progress, overall, and external attempts)
  quiz-resolve.js         # Resolve quiz items into renderable/exportable questions
  question-time-limit.js  # Character-count time heuristic (15s / 30s / 60s)
  qti-export.js           # QTI XML/ZIP export builder
  markdown.js             # C-style unescape and CommonMark-to-plain-text stripping (used for exports, etc.)
  rate-limit.js           # In-memory sliding/fixed-window rate limiter middleware
  retime_questiondb.js    # CLI script to backfill question time limits
routes/
  api.js                  # Mounted at /api (with global apiRateLimiter): public read endpoints, mastery, generation, owner CRUD & reorder
  progress.js             # Student progress test (/progress/:attemptId/*) and overall test (/overall/:attemptId/*) flows + AI Coach
  teacher.js              # Mounted behind isAuthenticated: courses, tasks, units, vocab, questions, generator, prompts, quizzes, import/export, classes, mastery, Formbar polls
db/
  init.sql                # Canonical SQLite schema (source of truth for fresh installs)
  init-db.js              # Executes db/init.sql
  migrate-all.js          # Runs init-db.js + all migrate-*.js scripts in sorted order
  migrate-*.js            # Standalone idempotent schema migration scripts
views/
  index.ejs, login.ejs    # Home and login views
  partials/               # Shared head, nav, footer, teacher-header
  teacher/                # Course/task/unit/vocab/quiz/question/generator/import management UIs
  classes/                # Class list & teacher class management UIs
  quiz/                   # Quiz taking, results, overall-results, AI coach UIs
  mastery/                # Student and teacher mastery dashboards
public/
  css/site.css            # Global styles
  js/dragorder.js         # Drag-and-drop reordering client script
  js/markdown.js          # Client-side markdown rendering
  upload_template.xlsx    # Blank Excel course import template
  10th_import.xlsx        # Sample Excel course import
uploads/
  generation-prompts/     # Runtime content-addressed uploaded files + .txt extracted sidecars (gitignored)
wiki/
  Home.md                 # End-user guide (auto-published to GitHub Wiki on push to main)
  api.md                  # Public API reference & tutorials (auto-published to GitHub Wiki on push to main)
.github/workflows/
  publish-wiki.yml        # Syncs wiki/ to the GitHub Wiki repo on push to main
.env.example              # Template for all supported environment variables
goals.md                  # Working backlog / feature notes
README.md                 # Brief user, API, and setup guide
```

## 4. Capabilities & Key Invariants

### Authentication & Authorization
- **Formbar RC hosts**: OAuth uses `FORMBAR_CLIENT_URL` (alias `AUTH_URL`); REST/Socket.IO use `FORMBAR_API_URL` under `/api/v1`. Defaults: `https://formbeta.yorktechapps.com` and `https://formbarapi.yorktechapps.com`. Shared helpers live in `lib/formbar-http.js` (including `X-Anonymous-Client-Id` and one retry on HTTP 428).
- **Web UI**: Formbar OAuth via `GET /login` redirects to `${FORMBAR_CLIENT_URL}/oauth?redirectURL=...`, verifies `?token=` with Bearer `GET /api/v1/user/me`, upserts the user in `users` (matching `formbar_id` or `username`), and stores `req.session.token`, `req.session.formbarToken`, `req.session.user`, and `req.session.userId`.
- **Teacher role**: `res.locals.isTeacher` is `true` when `req.session.token.permissions >= 4`.
- **Route guards**:
  - `app.js` mounts `/api` and `routes/progress.js` before `isAuthenticated`, and mounts `routes/teacher.js` behind `isAuthenticated`.
  - Teacher/owner routes enforce `requireTeacher`, `requireCourseOwner`, `requireClassTeacher`, or `requireClassMember`.
- **API auth** (`lib/formbar-auth.js`): Accepts either an active session or a Formbar API key via `API`, `X-API-Key`, `Authorization: Bearer`, or `?api_key=`. Keys are validated against `${FORMBAR_API_URL}/api/v1/user/me` (with `/me` fallback) and auto-linked/created in `users` by `formbar_id` via `findOrCreateLocalUser`. Acting on behalf of another student (`student=FORMBAR_ID`) on mastery endpoints requires a Teacher (`permissions >= 4`) or Manager (`permissions >= 5`) account.
- **Public vs. private API**: `GET /api/course` returns only `is_public = 1`. Owner CRUD/reorder endpoints live under `/api/courses/...` (plural) and require course ownership.

### Data Model & Question Quality
- Hierarchy: `courses` -> `tasks` -> `questions`; `units` link to `tasks` (`unit_tasks`) and `vocab_terms` (`unit_vocab`); `quizzes` store snapshot references to questions (`quiz_questions`).
- **Bad question filtering**: Questions with `quality = 'bad'` MUST remain excluded (`COALESCE(quality, '') != 'bad'`) from student quizzes, progress/overall tests, Formbar polls, exports, and API reads/picks. They are intentionally retained in the DB as negative few-shot examples for `lib/question-generator.js`.
- **Question timing**: `questions.time` defaults to `30` and uses `15`, `30`, or `60` seconds via `lib/question-time-limit.js`.
- **Sort ordering**: Resources with `sort_order` support drag-and-drop reordering and expose `sort_order` in API responses.

### AI Question Generation & Prompt Context
- `lib/question-generator.js` uses task name/target/description, `good`/`bad` examples (with `quality_reason`), and optional `additionalContext` (text + extracted file contents) via OpenAI Responses API (`web_search` enabled), then shuffles answers and recalculates `correct_index`.
- `lib/prompt-context.js` stores prompt combos in `generation_prompts` / `generation_prompt_files` and writes content-addressed binaries + `.txt` sidecars under `uploads/generation-prompts/`.
- Limits (configurable via `lib/config.js`): max 5 files, 50 MB per file / total, 50,000 total words.
- `app.js` runs `cleanupUnusedGenerationPrompts()` at startup (+15s) and hourly to prune prompts and orphaned files unused for > 1 hour.
- Generation endpoints are protected by `questionGenerateLimiter` (default 12 req / 60s).

### Mastery, Tests & API Picking
- Mastery is tracked per `(user_id, course_id, task_id)` in `task_mastery` (`0.0` to `1.0`), using class course mastery intensity windows (`relaxed` / `standard` / `intense` from `lib/config.js`). `getLastNTaskMastery` counts regular quizzes, progress tests, overall tests, and external API mastery attempts (`metadata.type = 'external'`); `quiz_id = 0` attempts (progress/overall/external) are never pruned by best-score cleanup.
- Mastery-weighted API picking (`lib/progress-quiz.js`):
  - `GET /api/course/:id?pick=N&student=Y` (optional `&class=C`, verified against `class_courses`; `&class=` without `student` returns `400`).
  - `GET /api/unit/:id?pick=N&student=Y` (single unit ID via `pickProgressQuestionsForUnit`).
  - Picks without `student`, multi-unit `+` picks, and task picks use uniform random sampling without replacement.
- **Third-party mastery API** (`lib/mastery-service.js`, `routes/api.js`):
  - `GET /api/mastery/question` — read-only mastery-targeted question pick (`student`, `class`, `course`, `unit`, `pick`, `hideAnswers`).
  - `POST /api/mastery/question` — creates a one-time external attempt (`quiz_id = 0`, `metadata.type = 'external'`) and returns `attemptId`, resolved `scope`, and questions without answers.
  - `POST /api/mastery/answer` (alias `POST /api/mastery/attempts/:attemptId/submit`) — grades the attempt once (`409` if already graded), updates `task_mastery` using the class's `mastery_intensity` window, and returns before/after mastery.
  - Scope resolution (allows any `class_members` role — both `student` and `teacher` — auto-syncing from Formbar when needed; class-wide student mastery aggregations still filter strictly to `role = 'student'`): `unit` -> `course` -> `class` (focused course if set, else lowest-mastery assigned course) -> all classes (active Formbar class via `GET /api/user/{id}/class` first, else lowest-mastery course across enrolled classes).
- Combined `+` IDs (e.g. `/api/unit/1+3?pick=5`, `/api/task/117+118/questions`) are supported on unit and task endpoints, not on course endpoints.

## 5. Routines After Each Change

Run through this checklist after every code or schema change:

1. **Syntax & Sanity Check**
   - Run `node --check <file>` on every modified `.js` file (no test runner is configured).
   - Verify changed routes/views render and handle errors cleanly without crashing `node app.js`.
   - Confirm no unintended modifications to runtime/ignored artifacts (`db/database.db`, `db/sessions.db`, `.env`, `uploads/`).

2. **Database Schema & Migrations** (whenever tables, columns, or indexes change)
   - Update `db/init.sql` so fresh installs get the new schema.
   - Add a new idempotent `db/migrate-<descriptive-name>.js` script (guarding with `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, or `PRAGMA table_info(...)` checks) so existing databases upgrade safely.
   - Run `npm run migrate` and verify it exits with code `0` cleanly (and is safe to run twice).

3. **Configuration & Environment Variables** (whenever new env vars or defaults are added)
   - Parse and default the setting in `lib/config.js` (or document why it is read directly).
   - Add the variable with a sensible example value to `.env.example`.

4. **Security & Data Invariants** (whenever routes or queries are added/edited)
   - Verify appropriate auth middleware (`isAuthenticated`, `requireTeacher`, `requireCourseOwner`, `requireClassTeacher`, `requireClassMember`, `apiAuthentication`) is applied.
   - Verify rate limiting is applied to any new `/api/*` or OpenAI-backed endpoint.
   - Verify `COALESCE(quality, '') != 'bad'` is preserved on any student-facing, export, poll, or API question query.
   - Use parameterized SQL (`?`) via `lib/db.js` (`run`, `get`, `all`); never interpolate user input into SQL strings.

5. **Documentation Sync** (keep docs aligned with code)
   - **API changes** (endpoints, query params, auth, rate limits, response shapes): update `wiki/api.md` (and `README.md` if high-level API guide changes).
   - **Teacher/student feature or UI workflow changes**: update `wiki/Home.md` (and `README.md` if setup or core usage changes).
   - Note: `wiki/` is automatically published to the GitHub Wiki on push to `main` via `.github/workflows/publish-wiki.yml`.
   - **Structural or convention changes** (new modules, routes, scripts, or invariants): update this `AGENTS.md`.
