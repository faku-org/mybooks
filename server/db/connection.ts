import { Database } from 'bun:sqlite'
import schema from './schema.sql' with { type: 'text' }

export const DEFAULT_DB_PATH = Bun.env.MYBOOKS_DB ?? 'data/mybooks.db'

export function openDb(path: string = DEFAULT_DB_PATH): Database {
  const db = new Database(path, { create: true, strict: true })
  db.run('PRAGMA journal_mode = WAL')
  db.run('PRAGMA foreign_keys = ON')
  db.run('PRAGMA busy_timeout = 5000')
  db.run(schema)
  return db
}
