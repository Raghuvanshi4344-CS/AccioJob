import test from "node:test";
import assert from "node:assert/strict";
import { bucketFor, normalizeBall, pointsForPrediction, safeQuestionAnswer, scorecard } from "../src/domain.js";

test("scorecard counts legal balls only and includes run rate", () => {
  const rows = scorecard([
    { innings: 1, runs: 4, wicket: false, is_legal: true },
    { innings: 1, runs: 1, wicket: false, is_legal: false },
    { innings: 1, runs: 2, wicket: true, is_legal: true }
  ]);
  assert.deepEqual(rows[0], { innings: 1, runs: 7, wickets: 1, legalBalls: 2, overs: "0.2", runRate: 21 });
});

test("prediction buckets and adjacent scoring are correct", () => {
  assert.equal(bucketFor(5), "0-5");
  assert.equal(bucketFor(6), "6-10");
  assert.equal(bucketFor(11), "11+");
  assert.equal(pointsForPrediction("0-5", "0-5"), 10);
  assert.equal(pointsForPrediction("0-5", "6-10"), 3);
  assert.equal(pointsForPrediction("0-5", "11+"), 0);
});

test("ball sequence numbers are JSON integers", () => {
  assert.equal(normalizeBall({ seq: "42" }).seq, 42);
});

test("Ask the match refuses unsupported facts", () => {
  assert.match(safeQuestionAnswer("Who is top scorer?", [], []), /no recorded batting/i);
  assert.match(safeQuestionAnswer("What is the weather?", [], []), /can't answer/i);
});

test("Ask the match grounds current score in innings aggregates", () => {
  const answer = safeQuestionAnswer("What is the score?", [], [
    { innings: 1, runs: 32, wickets: 1, legalBalls: 18, overs: "3.0", runRate: 10.67 }
  ]);
  assert.equal(answer, "Current innings: 32/1 in 3.0 overs (run rate 10.67).");
});
