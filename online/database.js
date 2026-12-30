// The database of the app on the internet, at Turso. It is SQLite as well, and has the same three calls as node:sqlite.
import Database from 'libsql';

export function openRemote(address, options) {
  const db = new Database(address, options);
  const plain = (row) => { if (!row) return undefined; const { _metadata, ...rest } = row; return rest; }; // it adds how long each query took
  return {
    exec: (sql) => { db.exec(sql); },
    prepare: (sql) => { const s = db.prepare(sql); return { get: (...v) => plain(s.get(v)), all: (...v) => s.all(v).map(plain), run: (...v) => s.run(v) }; },
    close: () => { db.close(); },
  };
}
