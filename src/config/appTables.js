const RESUMEAI_TABLES = Object.freeze({
  users: "resumeai_users",
  resumes: "resumeai_resumes",
  matchAnalyses: "resumeai_match_analyses",
  jobApplications: "resumeai_job_applications",
  orders: "resumeai_orders",
  payments: "resumeai_payments",
  transactions: "resumeai_transactions",
  subscriptions: "resumeai_subscriptions",
});

const PREPVOICE_TABLES = Object.freeze({
  users: "prepvoice_users",
  sessions: "prepvoice_interview_sessions",
  turns: "prepvoice_interview_turns",
  orders: "prepvoice_orders",
  payments: "prepvoice_payments",
  transactions: "prepvoice_transactions",
  subscriptions: "prepvoice_subscriptions",
});

export function normalizeAppScope(scope) {
  return scope === "prepvoice" ? "prepvoice" : "resumeai";
}

export function getTables(scope = "resumeai") {
  return normalizeAppScope(scope) === "prepvoice" ? PREPVOICE_TABLES : RESUMEAI_TABLES;
}

export function attachAppScope(scope) {
  const resolved = normalizeAppScope(scope);
  return (req, _res, next) => {
    req.appScope = resolved;
    next();
  };
}

export { RESUMEAI_TABLES, PREPVOICE_TABLES };
