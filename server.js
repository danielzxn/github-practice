// Minimal Twilio Conversation Relay starter.
// Goal: prove the phone <-> Twilio <-> your server connection works.
// No LLM yet: the agent just repeats what the caller said.

require("dotenv").config();
const express = require("express");
const http = require("http");
const { WebSocketServer } = require("ws");
const twilio = require("twilio");

const PORT = process.env.PORT || 8080;
const DOMAIN = process.env.PUBLIC_DOMAIN; // e.g. abcd-1234.ngrok-free.app (no https://)

const app = express();
app.use(express.urlencoded({ extended: false })); // Twilio posts form-encoded webhooks
app.use(express.json());

// ---------------------------------------------------------------
// 1) TwiML: Twilio asks this URL "what should I do with this call?"
//    We answer: connect the call to our WebSocket via Conversation Relay.
// ---------------------------------------------------------------
const TRIAL_MODE = process.env.TRIAL_MODE === "true";

// Trial-mode helper: listen for speech, then send it to /gather.
function listen(vr, sayText) {
  const g = vr.gather({ input: "speech", action: "/gather", speechTimeout: "auto" });
  g.say(sayText);
  vr.redirect("/twiml"); // nothing heard -> ask again
}

// Trial mode: Twilio posts what the caller said here (SpeechResult).
app.post("/gather", (req, res) => {
  const said = req.body.SpeechResult || "nothing";
  console.log(`[trial] caller said: "${said}"`);
  const vr = new twilio.twiml.VoiceResponse();
  listen(vr, `You said: ${said}. Say something else.`);
  res.type("text/xml").send(vr.toString());
});

app.all("/twiml", (req, res) => {
  const vr = new twilio.twiml.VoiceResponse();
  if (TRIAL_MODE) {
    // Free trial: no Conversation Relay, so use basic <Gather> speech instead.
    listen(vr, "Hello! Trial connection works. Say something and I will repeat it.");
    return res.type("text/xml").send(vr.toString());
  }
  const connect = vr.connect();
  connect.conversationRelay({
    url: `wss://${DOMAIN}/relay`,
    welcomeGreeting: "Hello! Connection works. Say something and I will repeat it.",
    interruptible: "true",
  });
  res.type("text/xml").send(vr.toString());
});

// ---------------------------------------------------------------
// 2) Outbound call trigger: POST /call {"to": "+60123456789"}
//    Twilio rings that phone, then fetches /twiml when answered.
// ---------------------------------------------------------------
const client = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);

app.post("/call", async (req, res) => {
  try {
    const call = await client.calls.create({
      to: req.body.to,
      from: process.env.TWILIO_PHONE_NUMBER,
      url: `https://${DOMAIN}/twiml`,
      timeout: 20,
      statusCallback: `https://${DOMAIN}/status`,
      statusCallbackEvent: ["initiated", "ringing", "answered", "completed"],
    });
    res.json({ ok: true, callSid: call.sid });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 3) Call status updates (later: drives the backup-doctor logic)
app.post("/status", (req, res) => {
  console.log(`[status] ${req.body.CallSid} -> ${req.body.CallStatus}`);
  res.sendStatus(204);
});

// ---------------------------------------------------------------
// 4) WebSocket: Conversation Relay talks to us here during the call.
// ---------------------------------------------------------------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/relay" });

wss.on("connection", (ws) => {
  console.log("[ws] Twilio connected");

  ws.on("message", (raw) => {
    const msg = JSON.parse(raw);

    switch (msg.type) {
      case "setup":
        console.log(`[ws] setup, call ${msg.callSid} from ${msg.from} to ${msg.to}`);
        break;

      case "prompt":
        console.log(`[ws] caller said: "${msg.voicePrompt}"`);
        // Later: send msg.voicePrompt to the LLM and stream its tokens back.
        ws.send(JSON.stringify({
          type: "text",
          token: `You said: ${msg.voicePrompt}`,
          last: true,
        }));
        break;

      case "interrupt":
        console.log(`[ws] interrupted after: "${msg.utteranceUntilInterrupt}"`);
        break;

      case "error":
        console.error("[ws] relay error:", msg.description);
        break;

      default:
        console.log("[ws] other message:", msg);
    }
  });

  ws.on("close", () => console.log("[ws] call ended"));
});

server.listen(PORT, () => {
  console.log(`Server on http://localhost:${PORT}`);
  console.log(`TwiML URL for your number: https://${DOMAIN}/twiml`);
});
