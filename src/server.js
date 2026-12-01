import http from "node:http";
import dotenv from "dotenv";
import { createApp } from "./app.js";
import { testDbConnection } from "./config/db.js";
import { ensureUnifiedTables } from "./config/ensureUnifiedTables.js";
import { attachInterviewSocket } from "./ws/interviewSocket.js";

dotenv.config();

const PORT = process.env.PORT || 5001;
const app = createApp();
const server = http.createServer(app);
attachInterviewSocket(server);

server.listen(PORT, async () => {
  console.log(`\n🚀 Unified Backend API & WebSocket server running on http://localhost:${PORT}`);
  console.log(`   REST Health: http://localhost:${PORT}/health`);
  console.log(`   ResumeAI API: http://localhost:${PORT}/api/resumeai/*`);
  console.log(`   PrepVoice API: http://localhost:${PORT}/api/prepvoice/*`);
  console.log(`   WebSocket:    ws://localhost:${PORT}/ws/prepvoice/interview`);

  const dbOk = await testDbConnection();
  if (dbOk) {
    await ensureUnifiedTables();
  }
});
