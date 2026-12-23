import "./env.js";
import express from "express";
import cors from "cors";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { createServer } from "node:http";
import { Server } from "socket.io";
import Redis from "ioredis";
import { initializeDatabase, pool } from "./db.js";
import { bucketFor, formatInnings, makeCommentary, normalizeBall, safeQuestionAnswer } from "./domain.js";
import { generateCommentary, moderateMessage } from "./ai.js";

const PORT = Number(process.env.PORT || 4000);
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) throw new Error("JWT_SECRET is required");

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
  path: "/ws",
  cors: { origin: true, credentials: true },
  transports: ["websocket", "polling"]
});
app.use(cors({ origin: true }));
app.use(express.json({ limit: "16kb" }));

const liveClients = new Map();
const chatLimits = new Map();
let redisPublisher;

const asyncRoute = (handler) => (req, res, next) => handler(req, res, next).catch(next);

function tokenFor(user) {
  return jwt.sign({ sub: String(user.id), role: user.role }, JWT_SECRET, { expiresIn: "7d" });
}

function authenticate(req, res, next) {
  const token = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
  if (!token) return res.status(401).json({ error: "Authentication required" });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

function requireAdmin(req, res, next) {
  if (req.user?.role !== "admin") return res.status(403).json({ error: "Admin role required" });
  next();
}

function reserveChatSlot(userId) {
  const key = String(userId);
  const now = Date.now();
  const recent = (chatLimits.get(key) ?? []).filter((time) => now - time < 10000);
  if (recent.length >= 5) return false;
  chatLimits.set(key, [...recent, now]);
  return true;
}

function deliver(matchId, event, payload) {
  for (const client of liveClients.get(matchId) ?? []) {
    if (event === "ball" && client.replaying) {
      client.queue.push(payload);
    } else {
      client.socket.emit(event, payload);
      if (event === "ball") client.lastSeq = Math.max(client.lastSeq, payload.seq);
    }
  }
}

async function publish(matchId, event, payload) {
  const message = JSON.stringify({ matchId, event, payload });
  if (redisPublisher) {
    try {
      await redisPublisher.publish("krikbuzz:events", message);
    } catch (error) {
      console.error("Redis publish failed; delivering to this instance:", error);
      deliver(matchId, event, payload);
    }
  } else {
    deliver(matchId, event, payload);
  }
}

async function saveChatMessage(matchId, userId, name, text) {
  const result = await pool.query(
    `INSERT INTO chat_messages (match_id, user_id, user_name, text)
     VALUES ($1, $2, $3, $4) RETURNING id, user_name, text, created_at`,
    [matchId, userId, name, text.trim()]
  );
  const message = result.rows[0];
  await publish(matchId, "chat", message);
  return message;
}

io.on("connection", async (socket) => {
  const matchId = String(socket.handshake.query.matchId || "");
  const since = Math.max(0, Number.parseInt(String(socket.handshake.query.since || "0"), 10) || 0);
  if (!matchId) return socket.disconnect(true);
  const client = { socket, replaying: true, queue: [], lastSeq: since };
  const clients = liveClients.get(matchId) ?? new Set();
  clients.add(client);
  liveClients.set(matchId, clients);
  try {
    const result = await pool.query(
      "SELECT * FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC",
      [matchId, since]
    );
    for (const ball of result.rows) {
      const replayBall = normalizeBall(ball);
      socket.emit("ball", replayBall);
      client.lastSeq = Math.max(client.lastSeq, replayBall.seq);
    }
    client.queue.sort((a, b) => a.seq - b.seq);
    for (const ball of client.queue) {
      if (ball.seq > client.lastSeq) {
        socket.emit("ball", ball);
        client.lastSeq = ball.seq;
      }
    }
    client.queue = [];
    client.replaying = false;
  } catch (error) {
    console.error("Socket replay failed:", error);
    socket.emit("error", { error: "Unable to replay match feed" });
    socket.disconnect(true);
  }
  socket.on("disconnect", () => {
    clients.delete(client);
    if (!clients.size) liveClients.delete(matchId);
  });
  socket.on("chat:send", async ({ text } = {}) => {
    try {
      const auth = socket.handshake.auth?.token;
      const user = auth ? jwt.verify(auth, JWT_SECRET) : null;
      if (!user) return socket.emit("chat:error", { error: "Sign in to chat" });
      if (typeof text !== "string" || !text.trim() || text.length > 500) {
        return socket.emit("chat:error", { error: "Message must be 1–500 characters" });
      }
      if (!reserveChatSlot(user.sub)) {
        return socket.emit("chat:error", { error: "Chat rate limit: 5 messages per 10 seconds" });
      }
      if (await moderateMessage(text)) return socket.emit("chat:error", { error: "Message blocked by moderation" });
      const profile = await pool.query("SELECT name FROM users WHERE id = $1", [user.sub]);
      if (!profile.rowCount) return socket.emit("chat:error", { error: "User no longer exists" });
      await saveChatMessage(matchId, user.sub, profile.rows[0].name, text);
    } catch (error) {
      console.error("Socket chat failed:", error);
      socket.emit("chat:error", { error: "Unable to send message" });
    }
  });
});

app.get("/api/health", (_req, res) => res.json({ status: "ok" }));

app.post("/api/auth/signup", async (req, res, next) => {
  try {
    const { email, password, name } = req.body ?? {};
    if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        typeof password !== "string" || password.length < 8 ||
        typeof name !== "string" || !name.trim()) {
      return res.status(400).json({ error: "Provide a valid email, a name, and a password of at least 8 characters" });
    }
    const result = await pool.query(
      "INSERT INTO users (email, password_hash, name, role) VALUES ($1, $2, $3, 'fan') RETURNING id, email, name, role",
      [email.toLowerCase().trim(), await bcrypt.hash(password, 12), name.trim()]
    );
    const user = result.rows[0];
    res.status(201).json({ token: tokenFor(user), user });
  } catch (error) {
    if (error.code === "23505") return res.status(409).json({ error: "Email is already registered" });
    next(error);
  }
});

app.post("/api/auth/login", async (req, res, next) => {
  try {
    const { email, password } = req.body ?? {};
    if (typeof email !== "string" || typeof password !== "string") {
      return res.status(400).json({ error: "Email and password are required" });
    }
    const result = await pool.query("SELECT id, email, name, role, password_hash FROM users WHERE email = $1", [email.toLowerCase().trim()]);
    const user = result.rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: "Invalid email or password" });
    }
    delete user.password_hash;
    res.json({ token: tokenFor(user), user });
  } catch (error) {
    next(error);
  }
});

app.get("/api/matches", asyncRoute(async (_req, res) => {
  const [matches, summaries] = await Promise.all([
    pool.query("SELECT * FROM matches ORDER BY created_at DESC"),
    pool.query(
      `SELECT match_id, innings, SUM(runs)::int AS runs,
              COUNT(*) FILTER (WHERE wicket)::int AS wickets,
              COUNT(*) FILTER (WHERE is_legal)::int AS "legalBalls",
              MAX(seq)::bigint AS innings_seq,
              MAX(MAX(seq)) OVER (PARTITION BY match_id)::bigint AS latest_seq
       FROM balls GROUP BY match_id, innings ORDER BY match_id, innings`
    )
  ]);
  const scoreByMatch = new Map();
  for (const row of summaries.rows) {
    const current = scoreByMatch.get(row.match_id) ?? { innings: [], latestSeq: 0 };
    current.innings.push(formatInnings({
      innings: row.innings, runs: row.runs, wickets: row.wickets, legalBalls: row.legalBalls
    }));
    current.latestSeq = Number(row.latest_seq);
    scoreByMatch.set(row.match_id, current);
  }
  res.json({
    matches: matches.rows.map((match) => ({
      ...match,
      innings: scoreByMatch.get(match.id)?.innings ?? [],
      latestSeq: scoreByMatch.get(match.id)?.latestSeq ?? 0
    }))
  });
}));

app.get("/api/matches/:id/balls", asyncRoute(async (req, res) => {
  const since = Math.max(0, Number.parseInt(req.query.since || "0", 10) || 0);
  const result = await pool.query(
    "SELECT * FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC",
    [req.params.id, since]
  );
  res.json({ balls: result.rows.map(normalizeBall) });
}));

app.post("/api/matches/:id/predictions", authenticate, async (req, res, next) => {
  const { innings, over, bucket } = req.body ?? {};
  if (!Number.isInteger(innings) || innings < 1 || !Number.isInteger(over) || over < 1 ||
      !["0-5", "6-10", "11+"].includes(bucket)) {
    return res.status(400).json({ error: "innings, over, and a valid bucket are required" });
  }
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const exists = await client.query("SELECT 1 FROM matches WHERE id = $1 FOR UPDATE", [req.params.id]);
    if (!exists.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Match not found" });
    }
    const started = await client.query(
      "SELECT 1 FROM balls WHERE match_id = $1 AND innings = $2 AND over_number = $3 LIMIT 1",
      [req.params.id, innings, over]
    );
    if (started.rowCount) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Predictions are locked once the over starts" });
    }
    const result = await client.query(
      `INSERT INTO predictions (match_id, user_id, innings, over_number, bucket)
       VALUES ($1, $2, $3, $4, $5) RETURNING id, innings, over_number AS over, bucket, points`,
      [req.params.id, req.user.sub, innings, over, bucket]
    );
    await client.query("COMMIT");
    await publish(req.params.id, "leaderboard", await loadLeaderboard(req.params.id));
    res.status(201).json({ prediction: result.rows[0] });
  } catch (error) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    if (error.code === "23505") return res.status(409).json({ error: "You already predicted for this over" });
    next(error);
  } finally {
    client?.release();
  }
});

app.get("/api/matches/:id/leaderboard", asyncRoute(async (req, res) => {
  res.json({ leaderboard: await loadLeaderboard(req.params.id) });
}));

async function loadLeaderboard(matchId) {
  const result = await pool.query(
    `SELECT u.id AS user_id, u.name, COALESCE(SUM(p.points), 0)::int AS points,
            COUNT(p.points)::int AS scored_predictions
     FROM users u JOIN predictions p ON p.user_id = u.id AND p.match_id = $1
     GROUP BY u.id ORDER BY points DESC, u.name ASC LIMIT 100`,
    [matchId]
  );
  return result.rows;
}

app.get("/api/matches/:id/chat", asyncRoute(async (req, res) => {
  const result = await pool.query(
    "SELECT id, user_name, text, created_at FROM chat_messages WHERE match_id = $1 ORDER BY id DESC LIMIT 50",
    [req.params.id]
  );
  res.json({ messages: result.rows.reverse() });
}));

app.post("/api/matches/:id/chat", authenticate, asyncRoute(async (req, res) => {
  const { text } = req.body ?? {};
  if (typeof text !== "string" || !text.trim() || text.length > 500) {
    return res.status(400).json({ error: "Message must be 1–500 characters" });
  }
  if (!reserveChatSlot(req.user.sub)) {
    return res.status(429).json({ error: "Chat rate limit: 5 messages per 10 seconds" });
  }
  if (await moderateMessage(text)) return res.status(422).json({ error: "Message blocked by moderation" });
  const user = await pool.query("SELECT name FROM users WHERE id = $1", [req.user.sub]);
  if (!user.rowCount) return res.status(401).json({ error: "User no longer exists" });
  const message = await saveChatMessage(req.params.id, req.user.sub, user.rows[0].name, text);
  res.status(201).json({ message });
}));

app.post("/api/matches/:id/ask", asyncRoute(async (req, res) => {
  const { question } = req.body ?? {};
  if (typeof question !== "string" || !question.trim()) {
    return res.status(400).json({ error: "Question is required" });
  }
  const [players, score] = await Promise.all([
    pool.query(
      `SELECT batter AS name, SUM(bat_runs)::int AS runs
       FROM balls WHERE match_id = $1 GROUP BY batter ORDER BY runs DESC`,
      [req.params.id]
    ),
    pool.query(
      `SELECT innings, SUM(runs)::int AS runs,
              COUNT(*) FILTER (WHERE wicket)::int AS wickets,
              COUNT(*) FILTER (WHERE is_legal)::int AS "legalBalls"
       FROM balls WHERE match_id = $1 GROUP BY innings ORDER BY innings`,
      [req.params.id]
    )
  ]);
  res.json({ answer: safeQuestionAnswer(question, players.rows, score.rows.map(formatInnings)) });
}));

async function createBall(matchId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const match = await client.query("SELECT id FROM matches WHERE id = $1 FOR UPDATE", [matchId]);
    if (!match.rowCount) throw new Error(`Match ${matchId} does not exist`);
    const previous = await client.query(
      `SELECT innings, over_number, ball_in_over, seq
       FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT 1`,
      [matchId]
    );
    let innings = previous.rows[0]?.innings ?? 1;
    let overNumber = previous.rows[0]?.over_number ?? 1;
    let ballInOver = previous.rows[0]?.ball_in_over ?? 0;
    if (previous.rows[0]) {
      const overStats = await client.query(
        `SELECT COUNT(*) FILTER (WHERE is_legal)::int AS legal,
                COUNT(*) FILTER (WHERE wicket)::int AS wickets
         FROM balls WHERE match_id = $1 AND innings = $2`,
        [matchId, innings]
      );
      if (overStats.rows[0].legal >= 120 || overStats.rows[0].wickets >= 10) {
        innings += 1;
        overNumber = 1;
        ballInOver = 0;
      } else if (previous.rows[0].ball_in_over >= 6) {
        overNumber += 1;
        ballInOver = 0;
      }
    }
    const [batter, bowler] = [
      ["A. Sharma", "R. Desai", "V. Iyer", "S. Khan"][(overNumber + innings) % 4],
      ["J. Patel", "M. Singh", "K. Rao"][(overNumber + ballInOver) % 3]
    ];
    const isLegal = Math.random() > 0.08;
    const wicket = Math.random() < 0.035;
    const batRuns = wicket ? 0 : [0, 0, 1, 1, 2, 3, 4, 6][Math.floor(Math.random() * 8)];
    const extras = isLegal ? 0 : 1;
    const runs = batRuns + extras;
    const ball = {
      innings, over_number: overNumber, ball_in_over: ballInOver + (isLegal ? 1 : 0),
      batter, bowler, bat_runs: batRuns, extras, runs, is_legal: isLegal, wicket
    };
    ball.commentary = makeCommentary(ball);
    const result = await client.query(
      `INSERT INTO balls
        (match_id, innings, over_number, ball_in_over, batter, bowler, bat_runs, extras, runs, is_legal, wicket, commentary)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
      [matchId, ball.innings, ball.over_number, ball.ball_in_over, ball.batter, ball.bowler,
        ball.bat_runs, ball.extras, ball.runs, ball.is_legal, ball.wicket, ball.commentary]
    );
    const saved = result.rows[0];
    const overStats = await client.query(
      `SELECT COALESCE(SUM(runs), 0)::int AS runs, COUNT(*) FILTER (WHERE is_legal)::int AS legal
       FROM balls WHERE match_id = $1 AND innings = $2 AND over_number = $3`,
      [matchId, innings, overNumber]
    );
    const inningsStats = await client.query(
      `SELECT COUNT(*) FILTER (WHERE is_legal)::int AS legal, COUNT(*) FILTER (WHERE wicket)::int AS wickets
       FROM balls WHERE match_id = $1 AND innings = $2`,
      [matchId, innings]
    );
    if (overStats.rows[0].legal >= 6 || inningsStats.rows[0].legal >= 120 || inningsStats.rows[0].wickets >= 10) {
      const actualBucket = bucketFor(overStats.rows[0].runs);
      await client.query(
        `UPDATE predictions SET points = CASE
           WHEN bucket = $4 THEN 10
           WHEN (bucket = '0-5' AND $4 = '6-10') OR (bucket = '6-10' AND $4 IN ('0-5', '11+'))
             OR (bucket = '11+' AND $4 = '6-10') THEN 3 ELSE 0 END
         WHERE match_id = $1 AND innings = $2 AND over_number = $3 AND points IS NULL`,
        [matchId, innings, overNumber, actualBucket]
      );
    }
    await client.query("COMMIT");
    const deliveredBall = normalizeBall(saved);
    await publish(matchId, "ball", deliveredBall);
    if (overStats.rows[0].legal >= 6 || inningsStats.rows[0].legal >= 120 || inningsStats.rows[0].wickets >= 10) {
      await publish(matchId, "leaderboard", await loadLeaderboard(matchId));
    }
    generateCommentary(saved, saved.commentary).then(async (commentary) => {
      if (commentary === saved.commentary) return;
      await pool.query("UPDATE balls SET commentary = $1 WHERE seq = $2", [commentary, saved.seq]);
      await publish(matchId, "commentary", { seq: Number(saved.seq), commentary });
    }).catch((error) => console.error("AI commentary failed:", error));
    return deliveredBall;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

app.post("/api/matches/:id/simulate", authenticate, requireAdmin, asyncRoute(async (req, res) => {
  const result = await pool.query("SELECT 1 FROM matches WHERE id = $1", [req.params.id]);
  if (!result.rowCount) return res.status(404).json({ error: "Match not found" });
  res.status(201).json({ ball: await createBall(req.params.id) });
}));

app.use((error, _req, res, _next) => {
  console.error("API error:", error);
  res.status(500).json({ error: "Internal server error" });
});

async function start() {
  await initializeDatabase();
  if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
    const hash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 12);
    await pool.query(
      `INSERT INTO users (email, password_hash, name, role)
       VALUES ($1, $2, 'Krikbuzz Admin', 'admin')
       ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = 'admin'`,
      [process.env.ADMIN_EMAIL.toLowerCase(), hash]
    );
  }
  if (process.env.REDIS_URL) {
    const pub = new Redis(process.env.REDIS_URL);
    const sub = new Redis(process.env.REDIS_URL);
    await Promise.all([pub.ping(), sub.ping()]);
    await sub.subscribe("krikbuzz:events");
    sub.on("message", (_channel, message) => {
      try {
        const event = JSON.parse(message);
        deliver(event.matchId, event.event, event.payload);
      } catch (error) {
        console.error("Invalid Redis event:", error);
      }
    });
    redisPublisher = pub;
    console.log("Redis pub/sub enabled");
  }
  httpServer.listen(PORT, () => console.log(`Krikbuzz API listening on http://localhost:${PORT}`));
  setInterval(() => {
    createBall("demo").catch((error) => console.error("Ball simulator failed:", error));
  }, 2500);
}

start().catch((error) => {
  console.error("Startup failed:", error);
  process.exitCode = 1;
});
