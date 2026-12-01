export function quizTiming(quiz, nowUnix) {
  const opens = integerOrNull(quiz?.opensUnix);
  const closes = integerOrNull(quiz?.closesUnix);
  if (closes !== null && closes < nowUnix) return "closed_since_refresh";
  if (opens !== null && opens > nowUnix) return "not_open_yet";
  if (closes === null) return "open_no_close";
  if (closes - nowUnix <= 86_400) return "closing_within_24h";
  return "open";
}

export function summarizeQuizTimings(quizzes) {
  return {
    total: quizzes.length,
    open: quizzes.filter((quiz) => quiz.timing === "open").length,
    closingWithin24Hours: quizzes.filter((quiz) => quiz.timing === "closing_within_24h").length,
    notOpenYet: quizzes.filter((quiz) => quiz.timing === "not_open_yet").length,
    openWithoutClose: quizzes.filter((quiz) => quiz.timing === "open_no_close").length,
    closedSinceRefresh: quizzes.filter((quiz) => quiz.timing === "closed_since_refresh").length,
  };
}

function integerOrNull(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}
