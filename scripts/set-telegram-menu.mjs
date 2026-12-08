import path from "node:path";
import dotenv from "dotenv";

dotenv.config({ path: path.resolve(process.cwd(), ".env") });

const token = process.env.TELEGRAM_BOT_TOKEN;
const dashboardUrl = process.env.DASHBOARD_URL;

if (!token || !dashboardUrl) {
  console.error("Missing TELEGRAM_BOT_TOKEN or DASHBOARD_URL in .env");
  process.exit(1);
}

async function call(method, payload) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await response.json();
  if (!response.ok || !data.ok) {
    console.error(`${method} failed:`, data);
    process.exit(1);
  }
}

await call("setChatMenuButton", {
  menu_button: { type: "web_app", text: "Admin", web_app: { url: dashboardUrl } }
});
await call("setMyCommands", {
  commands: [
    { command: "admin", description: "Open the admin panel" },
    { command: "register", description: "Register as a Kishore member" }
  ]
});
console.log("Telegram menu button and commands set.");
