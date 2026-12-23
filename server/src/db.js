import "./env.js";
import pg from "pg";

const { Pool } = pg;
export const pool = new Pool({ connectionString: process.env.DATABASE_URL });

export async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS matches (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      home_team TEXT NOT NULL,
      away_team TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'live',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS balls (
      seq BIGSERIAL PRIMARY KEY,
      match_id TEXT NOT NULL REFERENCES matches(id),
      innings INTEGER NOT NULL,
      over_number INTEGER NOT NULL,
      ball_in_over INTEGER NOT NULL,
      batter TEXT NOT NULL,
      bowler TEXT NOT NULL,
      bat_runs INTEGER NOT NULL,
      extras INTEGER NOT NULL,
      runs INTEGER NOT NULL,
      is_legal BOOLEAN NOT NULL,
      wicket BOOLEAN NOT NULL DEFAULT FALSE,
      commentary TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS balls_match_seq_idx ON balls(match_id, seq);
    CREATE INDEX IF NOT EXISTS balls_match_over_idx ON balls(match_id, innings, over_number);
    CREATE TABLE IF NOT EXISTS predictions (
      id BIGSERIAL PRIMARY KEY,
      match_id TEXT NOT NULL REFERENCES matches(id),
      user_id BIGINT NOT NULL REFERENCES users(id),
      innings INTEGER NOT NULL,
      over_number INTEGER NOT NULL,
      bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
      points INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(match_id, user_id, innings, over_number)
    );
    CREATE TABLE IF NOT EXISTS chat_messages (
      id BIGSERIAL PRIMARY KEY,
      match_id TEXT NOT NULL REFERENCES matches(id),
      user_id BIGINT NOT NULL REFERENCES users(id),
      user_name TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS chat_match_created_idx ON chat_messages(match_id, created_at);
  `);
  await pool.query(
    `INSERT INTO matches (id, title, home_team, away_team)
     VALUES ('demo', 'Krikbuzz Live Demo', 'Mumbai Meteors', 'Chennai Chargers')
     ON CONFLICT (id) DO NOTHING`
  );
}
