export function scorecard(balls) {
  const totals = new Map();
  for (const ball of balls) {
    const row = totals.get(ball.innings) ?? { innings: ball.innings, runs: 0, wickets: 0, legalBalls: 0 };
    row.runs += ball.runs;
    row.wickets += Number(ball.wicket);
    if (ball.is_legal) row.legalBalls += 1;
    totals.set(ball.innings, row);
  }
  return [...totals.values()].map(formatInnings);
}

export function formatInnings(row) {
  return {
    ...row,
    overs: `${Math.floor(row.legalBalls / 6)}.${row.legalBalls % 6}`,
    runRate: row.legalBalls ? Number((row.runs / (row.legalBalls / 6)).toFixed(2)) : 0
  };
}

export function normalizeBall(ball) {
  return { ...ball, seq: Number(ball.seq) };
}

export function bucketFor(runs) {
  if (runs <= 5) return "0-5";
  if (runs <= 10) return "6-10";
  return "11+";
}

export function pointsForPrediction(predicted, actual) {
  if (predicted === actual) return 10;
  const buckets = ["0-5", "6-10", "11+"];
  return Math.abs(buckets.indexOf(predicted) - buckets.indexOf(actual)) === 1 ? 3 : 0;
}

export function makeCommentary(ball) {
  const result = ball.wicket
    ? `${ball.batter} is out; ${ball.bowler} takes a wicket.`
    : ball.runs === 0
      ? `${ball.bowler} keeps it tight; no runs for ${ball.batter}.`
      : `${ball.batter} adds ${ball.runs} ${ball.runs === 1 ? "run" : "runs"} off ${ball.bowler}.`;
  return result;
}

export function safeQuestionAnswer(question, rows, innings) {
  const text = question.toLowerCase();
  if (/top scorer|most runs|highest scorer|leading scorer/.test(text)) {
    if (!rows.length) return "There are no recorded batting figures yet.";
    const top = rows.reduce((a, b) => (b.runs > a.runs ? b : a));
    return `${top.name} is the top scorer with ${top.runs} runs.`;
  }
  if (/score|how many runs|total runs|wickets|overs|run rate/.test(text)) {
    const current = innings.at(-1);
    if (!current) return "There are no recorded balls yet, so I can't answer that from match data.";
    return `Current innings: ${current.runs}/${current.wickets} in ${current.overs} overs (run rate ${current.runRate}).`;
  }
  return "I can't answer that from the match data currently available.";
}
