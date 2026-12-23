import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { io } from "socket.io-client";

const API = import.meta.env.VITE_API_URL || "http://localhost:4000";
const SOCKET = import.meta.env.VITE_SOCKET_URL || API;

async function request(path, options = {}, token = null) {
  const authToken = token || sessionStorage.getItem("krikbuzz-token");
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
      ...options.headers
    }
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || "Request failed");
  return body;
}

function post(path, body, token) {
  return request(path, { method: "POST", body: JSON.stringify(body) }, token);
}

function App() {
  const [match, setMatch] = useState(null);
  const [balls, setBalls] = useState([]);
  const [messages, setMessages] = useState([]);
  const [leaderboard, setLeaderboard] = useState([]);
  const [user, setUser] = useState(() => {
    try { return JSON.parse(sessionStorage.getItem("krikbuzz-user")); } catch { return null; }
  });
  const [token, setToken] = useState(() => sessionStorage.getItem("krikbuzz-token"));
  const [authOpen, setAuthOpen] = useState(false);
  const [authMode, setAuthMode] = useState("login");
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState("");
  const [chatText, setChatText] = useState("");
  const [prediction, setPrediction] = useState("0-5");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const socketRef = useRef(null);
  const lastSeqRef = useRef(0);

  useEffect(() => {
    localStorage.removeItem("krikbuzz-token");
    localStorage.removeItem("krikbuzz-user");
  }, []);

  const refreshCommunity = useCallback(async () => {
    const [chat, board] = await Promise.all([
      request("/api/matches/demo/chat"),
      request("/api/matches/demo/leaderboard")
    ]);
    setMessages(chat.messages);
    setLeaderboard(board.leaderboard);
  }, []);

  useEffect(() => {
    let active = true;
    async function initialize() {
      try {
        const [matchData, community] = await Promise.all([
          request("/api/matches"),
          Promise.all([request("/api/matches/demo/chat"), request("/api/matches/demo/leaderboard")])
        ]);
        if (!active) return;
        const current = matchData.matches.find((item) => item.id === "demo");
        const startingSeq = Number(current?.latestSeq || 0);
        const ballData = await request(`/api/matches/demo/balls?since=${Math.max(0, startingSeq - 30)}`);
        if (!active) return;
        const newestFetchedSeq = Math.max(startingSeq, ...ballData.balls.map((ball) => Number(ball.seq)));
        const scoreWithNewBalls = ballData.balls.reduce(
          (score, ball) => Number(ball.seq) > startingSeq ? updateMatchScore(score, ball) : score,
          current
        );
        setMatch(scoreWithNewBalls);
        setBalls(ballData.balls);
        lastSeqRef.current = newestFetchedSeq;
        setMessages(community[0].messages);
        setLeaderboard(community[1].leaderboard);
        setError("");
        const socket = io(SOCKET, {
          path: "/ws",
          transports: ["websocket"],
          query: { matchId: "demo", since: String(lastSeqRef.current) },
          auth: { token: sessionStorage.getItem("krikbuzz-token") }
        });
        socketRef.current = socket;
        socket.on("ball", (ball) => {
          if (Number(ball.seq) <= lastSeqRef.current) return;
          lastSeqRef.current = Number(ball.seq);
          setBalls((previous) => [...previous, ball]);
          setMatch((previous) => previous ? updateMatchScore(previous, ball) : previous);
        });
        socket.on("commentary", ({ seq, commentary }) => {
          setBalls((previous) => previous.map((ball) => Number(ball.seq) === seq ? { ...ball, commentary } : ball));
        });
        socket.on("chat", (message) => setMessages((previous) => [...previous.slice(-49), message]));
        socket.on("leaderboard", (rows) => setLeaderboard(rows));
        socket.on("chat:error", (payload) => setNotice(payload.error));
        socket.on("connect_error", () => setError("Live connection interrupted. Reconnecting…"));
        socket.on("connect", () => setError(""));
      } catch (cause) {
        setError(cause.message || "Unable to connect to the live match.");
      }
    }
    initialize();
    return () => {
      active = false;
      socketRef.current?.disconnect();
    };
  }, []);

  useEffect(() => {
    const interval = setInterval(() => {
      refreshCommunity().catch(() => {});
    }, 12000);
    return () => clearInterval(interval);
  }, [refreshCommunity]);

  const innings = match?.innings || [];
  const currentInnings = innings.at(-1);
  const feed = useMemo(() => [...balls].slice(-30).reverse(), [balls]);

  async function submitAuth(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const body = Object.fromEntries(form.entries());
    try {
      const result = await post(`/api/auth/${authMode === "signup" ? "signup" : "login"}`, body);
      sessionStorage.setItem("krikbuzz-token", result.token);
      sessionStorage.setItem("krikbuzz-user", JSON.stringify(result.user));
      setToken(result.token);
      setUser(result.user);
      setAuthOpen(false);
      setNotice(`Welcome${result.user.name ? `, ${result.user.name}` : ""}!`);
      if (socketRef.current) {
        socketRef.current.auth = { token: result.token };
        socketRef.current.disconnect().connect();
      }
    } catch (cause) {
      setNotice(cause.message);
    }
  }

  function signOut() {
    sessionStorage.removeItem("krikbuzz-token");
    sessionStorage.removeItem("krikbuzz-user");
    setToken(null);
    setUser(null);
    if (socketRef.current) {
      socketRef.current.auth = { token: null };
      socketRef.current.disconnect().connect();
    }
  }

  async function sendChat(event) {
    event.preventDefault();
    if (!user) return setAuthOpen(true);
    try {
      const result = await post("/api/matches/demo/chat", { text: chatText }, token);
      setMessages((previous) => previous.some((item) => item.id === result.message.id) ? previous : [...previous.slice(-49), result.message]);
      setChatText("");
      setNotice("");
    } catch (cause) {
      setNotice(cause.message);
    }
  }

  async function submitPrediction(event) {
    event.preventDefault();
    if (!user) return setAuthOpen(true);
    const inningsEnded = currentInnings &&
      (currentInnings.legalBalls >= 120 || currentInnings.wickets >= 10);
    const targetInnings = currentInnings ? currentInnings.innings + Number(inningsEnded) : 1;
    const latestOver = balls.reduce((latest, ball) => (
      ball.innings === targetInnings ? Math.max(latest, Number(ball.over_number)) : latest
    ), 0);
    const nextOver = inningsEnded ? 1 : latestOver + 1;
    try {
      await post("/api/matches/demo/predictions", {
        innings: targetInnings, over: nextOver, bucket: prediction
      }, token);
      setNotice(`Prediction locked for over ${nextOver}.`);
    } catch (cause) {
      setNotice(cause.message.includes("already predicted")
        ? "You already predicted for that over. Try the next one."
        : cause.message);
    }
  }

  async function askMatch(event) {
    event.preventDefault();
    try {
      const result = await post("/api/matches/demo/ask", { question });
      setAnswer(result.answer);
    } catch (cause) {
      setAnswer(cause.message);
    }
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="#" aria-label="Krikbuzz Live home"><span className="brand-mark">K</span><span>KRIKBUZZ <b>LIVE</b></span></a>
        <div className="header-actions">
          <span className="live-pill"><i /> LIVE NOW</span>
          {user ? <button className="quiet-button" onClick={signOut}>{user.name} · Sign out</button> : <button className="login-button" onClick={() => setAuthOpen(true)}>Sign in</button>}
        </div>
      </header>

      <section className="hero">
        <div className="eyebrow"><span className="live-pulse" /> MATCH CENTRE <span className="divider">/</span> DEMO T20</div>
        <div className="scoreboard">
          <div className="team team-home"><div className="team-emblem blue">MM</div><div><h2>Mumbai Meteors</h2><p>MUM</p></div></div>
          <div className="score-main">
            {currentInnings ? <><div className="runs">{currentInnings.runs}<span>/{currentInnings.wickets}</span></div><div className="overs">{currentInnings.overs} <span>OVERS</span></div></> : <div className="loading-score">Waiting for first ball…</div>}
            <div className="run-rate">RUN RATE <b>{currentInnings?.runRate?.toFixed(2) || "0.00"}</b></div>
          </div>
          <div className="team team-away"><div><h2>Chennai Chargers</h2><p>CHE</p></div><div className="team-emblem orange">CC</div></div>
        </div>
        <div className="match-meta"><span><span className="live-dot" /> {match?.title || "Krikbuzz Live Demo"}</span><span>Always-on T20 simulation · Every ball, live</span></div>
        {error && <div role="status" className="connection-banner">{error}</div>}
      </section>

      <nav className="tabs" aria-label="Match sections"><a className="active" href="#score">Match</a><a href="#feed">Commentary</a><a href="#predict">Predict</a><a href="#fans">Fans</a></nav>

      <div className="content-grid" id="score">
        <div className="main-column">
          <section className="card feed-card" id="feed">
            <div className="section-heading"><div><span className="section-kicker">THE ACTION</span><h2>Ball-by-ball</h2></div><span className="live-tag"><i /> LIVE</span></div>
            <div className="ball-list" aria-live="polite" aria-label="Recent deliveries. Scroll for earlier balls." tabIndex={0}>
              {feed.length ? feed.map((ball) => (
                <article className="ball-row" key={ball.seq}>
                  <div className="ball-number">{ball.over_number}.{ball.ball_in_over || "•"}</div>
                  <div className={`ball-result ${ball.wicket ? "wicket" : ball.runs >= 4 ? "boundary" : ""}`}>{ball.wicket ? "W" : ball.runs}</div>
                  <div className="ball-copy"><b>{ball.commentary}</b><span>{ball.batter} · {ball.bowler}</span></div>
                  <span className="seq-label">#{ball.seq}</span>
                </article>
              )) : <p className="empty-state">The first delivery is on its way…</p>}
            </div>
          </section>
          <section className="card ask-card">
            <div className="ask-icon" aria-hidden="true">✦</div><div className="ask-content"><span className="section-kicker">MATCH DATA, ANSWERED</span><h2>Ask the match</h2><p>Answers are grounded in the live scorecard. No made-up stats.</p>
              <form className="ask-form" onSubmit={askMatch}><label className="sr-only" htmlFor="question">Ask a match question</label><input id="question" value={question} onChange={(event) => setQuestion(event.target.value)} placeholder="Who is the top scorer?" /><button aria-label="Ask question">↗</button></form>
              {answer && <p className="answer" role="status">{answer}</p>}
            </div>
          </section>
        </div>

        <aside className="side-column">
          <section className="card predict-card" id="predict">
            <div className="section-heading"><div><span className="section-kicker">BACK YOUR INSTINCT</span><h2>Over predictor</h2></div><span className="predict-icon">↗</span></div>
            <p className="muted">How many runs in the next over?</p>
            <form onSubmit={submitPrediction}><div className="bucket-options">{["0-5", "6-10", "11+"].map((bucket) => <label key={bucket} className={prediction === bucket ? "selected" : ""}><input type="radio" name="bucket" value={bucket} checked={prediction === bucket} onChange={() => setPrediction(bucket)} /><span>{bucket}</span><small>{bucket === "11+" ? "BIG OVER" : "RUNS"}</small></label>)}</div><button className="primary-button">Lock my prediction <span>→</span></button></form>
            <div className="prediction-note">10 pts exact · 3 pts adjacent <span>🔒 Locks when over begins</span></div>
          </section>
          <section className="card leaderboard-card">
            <div className="section-heading"><div><span className="section-kicker">FAN LEAGUE</span><h2>Leaderboard</h2></div><span className="trophy">♧</span></div>
            {leaderboard.length ? <ol className="leader-list">{leaderboard.slice(0, 5).map((fan, index) => <li key={fan.user_id}><span className={`rank rank-${index + 1}`}>{String(index + 1).padStart(2, "0")}</span><span className="fan-avatar">{fan.name.slice(0, 1).toUpperCase()}</span><b>{fan.name}</b><span className="points">{fan.points} <small>pts</small></span></li>)}</ol> : <p className="empty-state">Make the first prediction to join the board.</p>}
          </section>
        </aside>
      </div>

      <section className="card chat-card" id="fans">
        <div className="chat-heading"><div><span className="section-kicker">THE STANDS</span><h2>Fan chat <span className="fan-count">● {messages.length} recent</span></h2></div><span className="chat-lock">Be kind · 5 messages / 10 sec</span></div>
        <div className="chat-messages" aria-live="polite">{messages.length ? messages.slice(-8).map((message) => <p key={message.id}><b>{message.user_name}</b><span>{message.text}</span></p>) : <p className="empty-state">The stands are quiet. Start the conversation.</p>}</div>
        <form className="chat-form" onSubmit={sendChat}><label className="sr-only" htmlFor="chat">Write a message</label><input id="chat" value={chatText} onChange={(event) => setChatText(event.target.value)} maxLength={500} placeholder={user ? "Say something to the fans…" : "Sign in to join the conversation"} /><button aria-label="Send message" disabled={!chatText.trim()}>➤</button></form>
        {notice && <p className="notice" role="status">{notice}</p>}
      </section>

      <footer><span className="brand-mark small">K</span><span>Every ball. Every fan. <b>One game.</b></span><span className="footer-status"><i /> FEED CONNECTED</span></footer>

      {authOpen && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && setAuthOpen(false)}><section className="auth-modal" role="dialog" aria-modal="true" aria-labelledby="auth-title"><button className="modal-close" aria-label="Close" onClick={() => setAuthOpen(false)}>×</button><span className="section-kicker">JOIN THE STANDS</span><h2 id="auth-title">{authMode === "login" ? "Welcome back" : "Create your fan account"}</h2><form onSubmit={submitAuth}>{authMode === "signup" && <label>Your name<input name="name" required autoComplete="name" /></label>}<label>Email<input name="email" type="email" required autoComplete="email" /></label><label>Password<input name="password" type="password" minLength="8" required autoComplete={authMode === "login" ? "current-password" : "new-password"} /></label><button className="primary-button">{authMode === "login" ? "Sign in" : "Create account"} <span>→</span></button></form><button className="switch-auth" onClick={() => setAuthMode(authMode === "login" ? "signup" : "login")}>{authMode === "login" ? "New here? Create an account" : "Already a fan? Sign in"}</button></section></div>}
    </main>
  );
}

function updateMatchScore(match, ball) {
  const innings = [...(match.innings || [])];
  let current = innings.find((row) => row.innings === ball.innings);
  if (!current) {
    current = { innings: ball.innings, runs: 0, wickets: 0, legalBalls: 0 };
    innings.push(current);
  }
  current = { ...current, runs: current.runs + Number(ball.runs), wickets: current.wickets + Number(ball.wicket), legalBalls: current.legalBalls + Number(ball.is_legal) };
  current.overs = `${Math.floor(current.legalBalls / 6)}.${current.legalBalls % 6}`;
  current.runRate = current.legalBalls ? Number((current.runs / (current.legalBalls / 6)).toFixed(2)) : 0;
  return { ...match, innings: [...innings.filter((row) => row.innings !== ball.innings), current].sort((a, b) => a.innings - b.innings), latestSeq: Number(ball.seq) };
}

export default App;
