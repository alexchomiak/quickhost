function initialize(db) {
  db.execute(`CREATE TABLE IF NOT EXISTS rsvps (
    name TEXT PRIMARY KEY COLLATE NOCASE,
    attending INTEGER NOT NULL CHECK(attending IN (0, 1))
  )`);
}

export default {
  'POST /rsvp': async ({db, body}) => {
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 80 || typeof body?.attending !== 'boolean') {
      return {success: false, message: 'Enter a name and choose whether you can attend.'};
    }
    initialize(db);
    db.execute('INSERT INTO rsvps (name, attending) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET attending=excluded.attending',
      [name, body.attending]);
    return {success: true};
  },
  'GET /summary': ({db}) => {
    initialize(db);
    return db.query('SELECT COUNT(*) AS responses, COALESCE(SUM(attending), 0) AS attending FROM rsvps')[0];
  },
};
