const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const dbPath = path.join(__dirname, 'database.db');
const db = new sqlite3.Database(dbPath);

function all(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows || []);
    });
  });
}

function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve(this);
    });
  });
}

async function hasColumn(table, column) {
  const cols = await all('PRAGMA table_info(' + table + ')');
  return cols.some((c) => c.name === column);
}

async function migrate() {
  try {
    const exists = await hasColumn('classes', 'focused_course_id');
    if (exists) {
      console.log('classes.focused_course_id already exists');
      return;
    }
    await run('ALTER TABLE classes ADD COLUMN focused_course_id INTEGER REFERENCES courses(id) ON DELETE SET NULL');
    console.log('Added classes.focused_course_id');
  } catch (err) {
    console.error('Error adding classes.focused_course_id:', err);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}

migrate();
