import jwt from "jsonwebtoken";

const JWT_SECRET = process.env.JWT_SECRET || "ai_resume_super_secret_jwt_key_2026";

export const authenticateToken = (req, res, next) => {
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.split(" ")[1];

  if (!token) {
    return res.status(401).json({ error: "Access denied. No authentication token provided." });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (req.appScope && decoded.app && decoded.app !== req.appScope) {
      return res.status(401).json({
        error: "Session token is not valid for this application. Please sign in again.",
        sessionExpired: true,
      });
    }
    req.user = decoded; // { id, email, name, app }
    next();
  } catch (err) {
    if (err.name === "TokenExpiredError") {
      return res.status(401).json({
        error: "Your 24-hour session has expired. Please sign in again.",
        sessionExpired: true,
      });
    }
    return res.status(401).json({
      error: "Invalid or expired session token. Please sign in again.",
      sessionExpired: true,
    });
  }
};

export const optionalAuth = (req, res, next) => {
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.split(" ")[1];
  if (!token) {
    req.user = null;
    return next();
  }
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    return next();
  } catch (err) {
    if (err.name === "TokenExpiredError") {
      return res.status(401).json({
        error: "Your 24-hour session has expired. Please sign in again.",
        sessionExpired: true,
      });
    }
    req.user = null;
    return next();
  }
};
