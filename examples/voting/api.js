const choices = ['Comedy', 'Science fiction', 'Mystery'];

function initialize(db) {
  db.execute('CREATE TABLE IF NOT EXISTS votes (voter TEXT PRIMARY KEY, choice TEXT NOT NULL)');
}

export default {
  'GET /results': ({db}) => {
    initialize(db);
    const votes = db.query('SELECT choice, COUNT(*) AS total FROM votes GROUP BY choice');
    return choices.map(choice => ({choice, total: votes.find(row => row.choice === choice)?.total ?? 0}));
  },
  'POST /vote': ({body, db}) => {
    if (!choices.includes(body?.choice) || typeof body?.voter !== 'string' || !/^[a-f0-9-]{36}$/.test(body.voter)) {
      return {success: false, message: 'Choose one of the listed options.'};
    }
    initialize(db);
    db.execute('INSERT INTO votes (voter, choice) VALUES (?, ?) ON CONFLICT(voter) DO UPDATE SET choice=excluded.choice',
      [body.voter, body.choice]);
    return {success: true};
  },
};
