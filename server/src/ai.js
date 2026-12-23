const model = process.env.GEMINI_MODEL || "gemini-4-hydrogen";
let commentaryInFlight = false;
let commentaryRetryAfter = 0;
let moderationRetryAfter = 0;
const abusiveLanguage = /\b(fuck|shit|bitch|cunt|nigger|faggot)\b/i;

async function generate(prompt) {
  if (!process.env.GEMINI_API_KEY) return null;
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 80, temperature: 0.2 } }),
      signal: AbortSignal.timeout(10000)
    }
  );
  if (!response.ok) {
    const details = (await response.text()).slice(0, 500);
    throw new Error(`Gemini request failed: ${response.status}${details ? `: ${details}` : ""}`);
  }
  const data = await response.json();
  return data.candidates?.[0]?.content?.parts?.map((part) => part.text).join("").trim() || null;
}

export async function generateCommentary(ball, fallback) {
  if (commentaryInFlight || Date.now() < commentaryRetryAfter) return fallback;
  commentaryInFlight = true;
  try {
    const text = await generate(
      `Write one short cricket commentary line using only these facts. Do not infer or add facts: ${JSON.stringify({
        batter: ball.batter, bowler: ball.bowler, runs: ball.runs, wicket: ball.wicket
      })}`
    );
    return text?.replace(/\s+/g, " ").slice(0, 180) || fallback;
  } catch (error) {
    commentaryRetryAfter = Date.now() + 30000;
    console.warn("Gemini commentary unavailable; using factual fallback for 30 seconds:", error.message);
    return fallback;
  } finally {
    commentaryInFlight = false;
  }
}

export async function moderateMessage(text) {
  if (!process.env.GEMINI_API_KEY || Date.now() < moderationRetryAfter) {
    return abusiveLanguage.test(text);
  }
  try {
    const result = await generate(
      `Classify this fan chat text for abusive, hateful, or threatening content. Reply only ALLOW or BLOCK. Text: ${JSON.stringify(text)}`
    );
    const decision = result?.trim().toUpperCase();
    if (decision === "BLOCK") return true;
    if (decision === "ALLOW") return false;
    throw new Error("Gemini moderation returned no valid decision");
  } catch (error) {
    moderationRetryAfter = Date.now() + 30000;
    console.warn("Gemini moderation unavailable; using local filter for 30 seconds:", error.message);
    return abusiveLanguage.test(text);
  }
}
