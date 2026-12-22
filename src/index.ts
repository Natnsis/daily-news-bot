import express, { type Request, type Response } from "express";
import dotenv from "dotenv";
import { launchBot } from "./bot.js";

dotenv.config();

const app = express();
const port = Number(process.env.PORT) || 3000;
// Set HOST=127.0.0.1 to keep the health check private (e.g. on a VPS).
const host = process.env.HOST || "0.0.0.0";

app.use(express.json());

const sendHealthResponse = (_req: Request, res: Response) => {
  res.status(200).json({
    status: "ok",
    message: "Daily News Bot Server is running",
  });
};

// Health check endpoints for hosting monitors
app.get("/health", sendHealthResponse);
app.get("/healt", sendHealthResponse);

// Root endpoint
app.get("/", (req: Request, res: Response) => {
  res.send("Telegram Daily News Bot is online.");
});

// Start Express server
const server = app.listen(port, host, () => {
  console.log(`Server is running on ${host}:${port}`);

  // Launch the Telegram bot
  launchBot();
});

// Graceful shutdown
process.on("SIGTERM", () => {
  console.log("SIGTERM signal received: closing HTTP server");
  server.close(() => {
    console.log("HTTP server closed");
  });
});

// trigger reload
