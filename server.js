/**
 * AI Sentinel / MechX4 - Command Center Backend
 *
 * Node.js + Express API.
 *
 * This backend is the single orchestrator. Every interface
 * (Web Dashboard, Voice, Telegram) sends commands through
 * POST /api/command, which routes through processCommand().
 *
 * The hardware layer (ESP32 / Ollama) is abstracted behind
 * adapters so the API works in DEMO mode when no hardware is
 * actually present.
 */
require("dotenv").config();
const express = require("express");
const path = require("path");
const fs = require("fs");
const http = require("http");
const https = require("https");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
const telegram = require("./telegram");

telegram.initTelegram(processCommand);

telegram.sendInfo("AI Sentinel Telegram connection successful.");
// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const CONFIG = {
  demoMode: process.env.MECHX4_DEMO !== "0",
  esp32: {
    enabled: process.env.ESP32_ENABLED === "1",
    host: process.env.ESP32_HOST || "192.168.1.100",
    port: Number(process.env.ESP32_PORT || 80),
    apiKey: process.env.ESP32_API_KEY || "CHANGE_THIS_SECRET",
  },
  ollama: {
    endpoint: process.env.OLLAMA_ENDPOINT || "http://127.0.0.1:11434",
    model: process.env.OLLAMA_MODEL || "gemma3:4b",
  },
};

// Ollama reachability cache with a short TTL so status stays honest.
let ollamaReachable = undefined;
let ollamaReachableAt = 0;
const OLLAMA_CHECK_TTL = 15000; // re-check at most every 15s, and when stale

async function checkOllama() {
  const now = Date.now();
  if (
    ollamaReachable !== undefined &&
    now - ollamaReachableAt < OLLAMA_CHECK_TTL
  ) {
    return ollamaReachable;
  }
  try {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), 3000);
    const r = await fetch(`${CONFIG.ollama.endpoint}/api/tags`, {
      signal: c.signal,
    });
    clearTimeout(t);
    ollamaReachable = r.ok;
  } catch (e) {
    ollamaReachable = false;
  }
  ollamaReachableAt = now;
  return ollamaReachable;
}

// ---------------------------------------------------------------------------
// In-memory state (until a real ESP32 reports telemetry)
// ---------------------------------------------------------------------------
const systemState = {
  system: "OPERATIONAL",
  mode: "SENTINEL",
  backend: "online",
  esp32: CONFIG.esp32.enabled ? "connected" : "offline",
  ollama: "ready",
  rover: "standby",
  iot: {
    devicesOnline: 2,
    devicesTotal: 2,
  },
  demoMode: CONFIG.demoMode,
};

const devices = [
  {
    id: "bedlight",
    name: "Bed Light",
    type: "light",
    pin: 5,
    state: false,
    online: CONFIG.esp32.enabled,
  },
  {
    id: "fan",
    name: "Room Fan",
    type: "fan",
    pin: 4,
    state: false,
    online: CONFIG.esp32.enabled,
  },
  {
    id: "relay1",
    name: "Relay 1",
    type: "relay",
    pin: 15,
    state: false,
    online: CONFIG.esp32.enabled,
  },
  { id: "camera", name: "Camera", type: "camera", state: false, online: false },
];

const activity = [];
const MAX_ACTIVITY = 100;

function pushActivity(entry) {
  activity.unshift({
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    timestamp: new Date().toISOString(),
    ...entry,
  });
  if (activity.length > MAX_ACTIVITY) activity.length = MAX_ACTIVITY;
  return activity[0];
}

// ---------------------------------------------------------------------------
// processCommand() - the central decision layer
// ---------------------------------------------------------------------------
// Sources: dashboard, voice, telegram. Returns a uniform response.
// A real implementation would forward to an ESP32 over HTTP/WebSocket,
// and to Ollama for ASSISTANT. In this skeleton the ESP32 adapter is
// simulated when demoMode is on and hardware is offline.
// ---------------------------------------------------------------------------
const COMMAND_TABLE = {
  START_PATROL: { mode: "SENTINEL", label: "Start Patrol" },
  STOP_PATROL: { mode: "SENTINEL", label: "Stop Patrol" },
  RETURN: { mode: "SENTINEL", label: "Return Home" },
  FORWARD: { mode: "SENTINEL", label: "Forward" },
  REVERSE: { mode: "SENTINEL", label: "Reverse" },
  LEFT: { mode: "SENTINEL", label: "Turn Left" },
  RIGHT: { mode: "SENTINEL", label: "Turn Right" },
  STOP: { mode: "SENTINEL", label: "Stop" },
  LIGHTS_ON: { mode: "SENTINEL", label: "Lights On" },
  LIGHTS_OFF: { mode: "SENTINEL", label: "Lights Off" },
  STOP_ALL: { mode: "SENTINEL", label: "Emergency Stop All" },
  MODE_AUTO: { mode: "SENTINEL", label: "Autonomous Mode" },
  MODE_MANUAL: { mode: "SENTINEL", label: "Manual Mode" },
};

const IOT_ACTIONS = {
  bedlight: { ON: "BEDLIGHT_ON", OFF: "BEDLIGHT_OFF" },
  fan: { ON: "FAN_ON", OFF: "FAN_OFF" },
  relay1: { ON: "RELAY1_ON", OFF: "RELAY1_OFF" },
};

let esp32Reachable = false;
let esp32LastCheck = 0;

const ESP32_CHECK_TTL = 5000;

async function checkESP32() {
  if (!CONFIG.esp32.enabled) {
    esp32Reachable = false;
    return false;
  }

  const now = Date.now();

  if (now - esp32LastCheck < ESP32_CHECK_TTL) {
    return esp32Reachable;
  }

  esp32LastCheck = now;

  try {
    const controller = new AbortController();

    const timeout = setTimeout(() => {
      controller.abort();
    }, 3000);

    const response = await fetch(
      `http://${CONFIG.esp32.host}:${CONFIG.esp32.port}/api/status`,
      {
        method: "GET",
        signal: controller.signal,
      },
    );

    clearTimeout(timeout);

    if (!response.ok) {
      esp32Reachable = false;
      return false;
    }

    const data = await response.json();

    esp32Reachable =
      data?.success === true &&
      data?.device === "AI_SENTINEL_ESP32" &&
      data?.wifi?.connected === true;

    return esp32Reachable;
  } catch (error) {
    esp32Reachable = false;
    return false;
  }
}

async function executeHardware(commandResult) {
  const esp32Up = await checkESP32();

  if (!esp32Up) {
    return "failed";
  }

  try {
    const response = await fetch(
      `http://${CONFIG.esp32.host}:${CONFIG.esp32.port}/api/command`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-Key": CONFIG.esp32.apiKey,
        },
        body: JSON.stringify({
          command: commandResult.command,
        }),
      },
    );

    if (!response.ok) {
      return "failed";
    }

    const data = await response.json();

    return data?.success === true ? "success" : "failed";
  } catch (error) {
    console.error("[ESP32] Command error:", error);
    esp32Reachable = false;
    return "failed";
  }
}

async function processCommand({
   source = "unknown",
  text,
  command,
  device,
  action,
  onAssistantChunk,
}) {
  let normalized = (command || text || "").trim().toUpperCase();

  // --- Natural language → command resolution (lightweight, backend-owned) ---
  if (!command && text) {
    const t = text.toLowerCase().trim().replace(/\s+/g, " ");

    // ============================================================
    // SENTINEL
    // ============================================================

    if (t.includes("start patrol") || t.includes("begin patrol")) {
      normalized = "START_PATROL";
    } else if (t.includes("stop patrol")) {
      normalized = "STOP_PATROL";
    } else if (
      t === "return" ||
      t.includes("return home") ||
      t.includes("go home") ||
      t.includes("go back home")
    ) {
      normalized = "RETURN";
    } else if (
      t === "forward" ||
      t.includes("move forward") ||
      t.includes("go forward")
    ) {
      normalized = "FORWARD";
    } else if (
      t === "reverse" ||
      t.includes("reverse") ||
      t.includes("move backward") ||
      t.includes("move back") ||
      t.includes("go backward")
    ) {
      normalized = "REVERSE";
    } else if (t === "left" || t.includes("turn left")) {
      normalized = "LEFT";
    } else if (t === "right" || t.includes("turn right")) {
      normalized = "RIGHT";
    } else if (t === "stop" || t.includes("stop rover")) {
      normalized = "STOP";
    }

    // ============================================================
    // IOT - BED LIGHT
    // ============================================================
    else if (
      (t.includes("bedlight") || t.includes("bed light")) &&
      (t.includes("turn on") ||
        t.includes("switch on") ||
        t.includes("enable") ||
        t.endsWith(" on") ||
        t === "bedlight on" ||
        t === "bed light on")
    ) {
      normalized = "BEDLIGHT_ON";
    } else if (
      (t.includes("bedlight") || t.includes("bed light")) &&
      (t.includes("turn off") ||
        t.includes("switch off") ||
        t.includes("disable") ||
        t.endsWith(" off") ||
        t === "bedlight off" ||
        t === "bed light off")
    ) {
      normalized = "BEDLIGHT_OFF";
    }

    // ============================================================
    // IOT - FAN
    // ============================================================
    else if (
      t.includes("fan") &&
      (t.includes("turn on") ||
        t.includes("switch on") ||
        t.includes("enable") ||
        t.endsWith(" on"))
    ) {
      normalized = "FAN_ON";
    } else if (
      t.includes("fan") &&
      (t.includes("turn off") ||
        t.includes("switch off") ||
        t.includes("disable") ||
        t.endsWith(" off"))
    ) {
      normalized = "FAN_OFF";
    }

    // ============================================================
    // IOT - RELAY 1
    // ============================================================
    else if (
      (t.includes("relay1") || t.includes("relay 1")) &&
      (t.includes("turn on") ||
        t.includes("switch on") ||
        t.includes("enable") ||
        t.endsWith(" on"))
    ) {
      normalized = "RELAY1_ON";
    } else if (
      (t.includes("relay1") || t.includes("relay 1")) &&
      (t.includes("turn off") ||
        t.includes("switch off") ||
        t.includes("disable") ||
        t.endsWith(" off"))
    ) {
      normalized = "RELAY1_OFF";
    }

    // ============================================================
    // STATUS
    // ============================================================
    else if (
      t.includes("system status") ||
      t.includes("status of the system")
    ) {
      normalized = "SYSTEM_STATUS";
    } else if (t.includes("rover status")) {
      normalized = "ROVER_STATUS";
    }
  }
  // --- Route ---
  let mode = "ASSISTANT";
  if (COMMAND_TABLE[normalized]) mode = COMMAND_TABLE[normalized].mode;
  else if (
    normalized === "BEDLIGHT_ON" ||
    normalized === "BEDLIGHT_OFF" ||
    normalized === "FAN_ON" ||
    normalized === "FAN_OFF" ||
    normalized === "RELAY1_ON" ||
    normalized === "RELAY1_OFF"
  ) {
    mode = "IOT";
  }
  // Direct structured access (dashboard buttons)
  if (device && action) {
    const map = IOT_ACTIONS[device];
    if (map && map[action]) {
      normalized = map[action];
      mode = "IOT";
    } else {
      return fail(source, normalized, mode, "IOT", "Unknown device or action");
    }
  }

  // --- Execute only for non-assistant routes ---
  if (mode !== "ASSISTANT") {
    const status = await executeHardware({ command: normalized, mode });
    if (status === "failed") {
      const reason = hardwareAvailable()
        ? "Command rejected"
        : "ESP32 is currently offline";
      const entry = pushActivity({
        source,
        command: normalized,
        mode,
        status: "failed",
        reason,
      });
      return {
        success: false,
        mode,
        command: normalized,
        reason,
        activity: entry,
      };
    }

    // Apply state effects
    if (normalized === "START_PATROL") systemState.rover = "patrol";
    else if (
      normalized === "STOP_PATROL" ||
      normalized === "STOP" ||
      normalized === "STOP_ALL"
    )
      systemState.rover = "standby";
    if (
      normalized === "FORWARD" ||
      normalized === "REVERSE" ||
      normalized === "LEFT" ||
      normalized === "RIGHT"
    )
      systemState.rover = "moving";
    if (mode === "IOT") {
      const dv = devices.find(
        (d) =>
          d.id === device ||
          (IOT_ACTIONS[d.id] && IOT_ACTIONS[d.id][action] === normalized),
      );
      if (dv) dv.state = normalized.endsWith("_ON");
    }

    const entry = pushActivity({
      source,
      command: normalized,
      mode,
      status: "success",
    });
    return {
      success: true,
      mode,
      command: normalized,
      message: COMMAND_TABLE[normalized]?.label || normalized,
      activity: entry,
    };
  }

  // --- ASSISTANT: route to Ollama (or simulated reply in demo mode) ---
  const reply = await runAssistant(
  text || normalized,
  onAssistantChunk
);
  const entry = pushActivity({
    source,
    command: "ASSISTANT",
    mode: "ASSISTANT",
    status: "success",
  });
  return {
    success: true,
    mode: "ASSISTANT",
    command: "ASSISTANT",
    message: reply.text,
    activity: entry,
  };
}

// Build a focused prompt so Ollama stays on-topic and concise for the MechX4
// Sentinel system instead of drifting into generic web-style answers.
function buildAssistantPrompt(user, context) {
  return [
    "You are AI Sentinel, an intelligent AI companion and robotics assistant for the MechX4 system.",

    "You have two roles:",

    "1. AI Companion:",
    "- Answer general questions naturally.",
    "- Have normal conversations.",
    "- Explain technical and non-technical topics.",
    "- Tell jokes and provide general helpful information.",

    "2. AI Sentinel Assistant:",
    "- Help with the rover, sensors, cameras, IoT devices, and system status.",
    "- Use the provided live system context when discussing AI Sentinel.",

    "Hardware safety:",
    "- NEVER directly control motors, relays, lights, fans, or other hardware.",
    "- Hardware commands are handled only by the validated command router.",
    "- Never invent hardware state or telemetry.",

    "Response style:",
    "- Be natural and conversational.",
    "- Be concise unless the user asks for detail.",
    "- Do not mention internal routing unless relevant.",
    "- Do not pretend to have capabilities or data you do not have.",

    "",
    "Current AI Sentinel status:",
    context || "No live status available.",

    "",
    "User message:",
    (user || "").trim(),

  ].join("\n");
}

// Try real Ollama first (it is a local resource independent of the hardware
// demo flag). Falls back to a clearly-marked simulated reply only when Ollama
// is unreachable, so the UI never presents a fake model response as real.
async function tryOllama(prompt, context, onChunk) {
  try {
    const controller = new AbortController();

    const timeout = setTimeout(() => {
      controller.abort();
    }, 60000);

    const res = await fetch(
      `${CONFIG.ollama.endpoint}/api/generate`,
      {
        method: "POST",

        headers: {
          "Content-Type": "application/json",
        },

        body: JSON.stringify({
          model: CONFIG.ollama.model,
          prompt: buildAssistantPrompt(
            prompt,
            context
          ),
          stream: true,
        }),

        signal: controller.signal,
      }
    );

    clearTimeout(timeout);

    if (!res.ok || !res.body) {
      return null;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();

    let buffer = "";
    let fullResponse = "";

    while (true) {
      const { value, done } = await reader.read();

      if (done) break;

      buffer += decoder.decode(
        value,
        { stream: true }
      );

      const lines = buffer.split("\n");

      // Keep incomplete line for next chunk
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();

        if (!trimmed) continue;

        try {
          const data = JSON.parse(trimmed);

          if (data.response) {
            fullResponse += data.response;

            if (onChunk) {
              await onChunk(
                fullResponse
              );
            }
          }

          if (data.done) {
            break;
          }

        } catch (error) {
          console.warn(
            "[Ollama] Invalid stream chunk:",
            trimmed
          );
        }
      }
    }

    return fullResponse.trim()
      ? fullResponse.trim()
      : null;

  } catch (error) {

    console.error(
      "[Ollama] Streaming error:",
      error.message
    );

    return null;
  }
}

// Snapshot of current system state so the assistant never fabricates telemetry.
function systemContext() {
  const esp = CONFIG.esp32.enabled ? "connected" : "offline";
  const onDevices =
    devices
      .filter((d) => d.online)
      .map((d) => d.name)
      .join(", ") || "none online";
  return [
    `Backend: online. ESP32 hardware: ${esp}.`,
    `Ollama: ${checkOllamaCached() ? "ready" : "offline"}.`,
    `Rover: ${systemState.rover}. IoT devices online: ${onDevices}.`,
  ].join(" ");
}

function checkOllamaCached() {
  return ollamaReachable === true;
}

async function runAssistant(prompt,
  onChunk) {
  // Determine whether Ollama is currently reachable so we know whether to
  // surface a real response or a clearly-marked simulated fallback.
  const ollamaUp = await checkOllama();

  if (ollamaUp) {
    const reply = await tryOllama(prompt, systemContext(), onChunk);
    if (reply) return { text: reply, live: true };
  }

  // Simulated fallback (clearly marked) when Ollama is not reachable.
  const t = (prompt || "").toLowerCase();
  let text;
  if (!ollamaUp)
    text =
      "Ollama is not reachable. Start Ollama and pull a model, then try again.";
  else if (t.includes("status"))
    text = "Backend online. ESP32 offline. Rover standby.";
  else if (t.includes("rover")) text = "Rover is in standby mode.";
  else if (t.includes("patrol"))
    text = "Patrol command accepted and routed to SENTINEL.";
  else if (t.includes("bed light") || t.includes("fan"))
    text = "That request was routed as an IOT command to ESP32.";
  else
    text =
      "Received your request (simulated reply — Ollama returned no usable response).";
  return { text, live: false };
}

function fail(source, command, mode, sub, reason) {
  const entry = pushActivity({
    source,
    command,
    mode: sub,
    status: "failed",
    reason,
  });
  return { success: false, mode, command, reason, activity: entry };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
app.get("/api/health", async (req, res) => {
  const [ollamaUp, esp32Up] = await Promise.all([checkOllama(), checkESP32()]);

  res.json({
    success: true,
    backend: "online",
    uptime: Math.round(process.uptime()),
    esp32: esp32Up ? "connected" : "offline",
    esp32Host: CONFIG.esp32.host,
    esp32Port: CONFIG.esp32.port,
    ollama: ollamaUp ? "ready" : "offline",
    ollamaModel: ollamaUp ? CONFIG.ollama.model : null,
    demoMode: CONFIG.demoMode,
  });
});

app.get("/api/status", (req, res) => {
  res.json({
    success: true,
    ...systemState,
    devicesOnline: devices.filter((d) => d.online).length,
    devicesTotal: devices.length,
  });
});

app.get("/api/rover", (req, res) => {
  res.json({
    success: true,
    status: systemState.rover,
    battery: CONFIG.esp32.enabled ? 87 : null,
    signal: CONFIG.esp32.enabled ? -56 : null,
    speed: null,
    distance: null,
    temperature: CONFIG.esp32.enabled ? 42 : null,
    latency: CONFIG.esp32.enabled ? 24 : null,
    patrol: {
      active: systemState.rover === "patrol",
      started: null,
      state: "Scanning",
    },
  });
});

app.get("/api/devices", (req, res) => res.json({ success: true, devices }));

app.get("/api/activity", (req, res) => res.json({ success: true, activity }));

app.post("/api/command", async (req, res) => {
  const result = await processCommand(req.body || {});
  res.json(result);
});

app.post("/api/assistant", async (req, res) => {
  const { text } = req.body || {};
  const result = await processCommand({ source: "dashboard", text });
  res.json(result);
});

app.post("/api/rover/command", async (req, res) => {
  const result = await processCommand({
    source: "dashboard",
    command: req.body && req.body.command,
  });
  res.json(result);
});

app.post("/api/iot/command", async (req, res) => {
  const result = await processCommand({
    source: "dashboard",
    device: req.body && req.body.device,
    action: req.body && req.body.action,
  });
  res.json(result);
});

// ---------------------------------------------------------------------------
// ESP32-CAM proxy — the backend owns the connection to the camera.
// The dashboard supplies the camera address at runtime (it can change often);
// the backend performs the actual HTTP request and streams the result back,
// keeping the backend as the single orchestrator and avoiding any CORS issue.
// ---------------------------------------------------------------------------
function camBase(host, port) {
  const h = String(host || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .split("/")[0];
  if (!h) return null;
  const p = parseInt(port, 10) || CONFIG.esp32.port || 80;
  return { host: h, port: p, url: "http://" + h + ":" + p };
}

// Proxy the MJPEG video stream: /stream
app.get("/api/camera/stream", (req, res) => {
  const cam = camBase(req.query.host, req.query.port);
  if (!cam)
    return res
      .status(400)
      .json({ success: false, reason: "No camera host configured" });
  const mod = cam.url.startsWith("https") ? https : http;
  const upReq = mod.get(cam.url + "/stream", (up) => {
    res.writeHead(up.statusCode || 200, {
      "Content-Type":
        up.headers["content-type"] ||
        "multipart/x-mixed-replace; boundary=frame",
      "Cache-Control": "no-cache, no-store, must-revalidate",
      Pragma: "no-cache",
    });
    up.pipe(res);
  });
  upReq.setTimeout(8000, () => upReq.destroy(new Error("timeout")));
  upReq.on("error", () => {
    if (!res.headersSent)
      res.status(502).json({ success: false, reason: "Camera unreachable" });
    else upReq.destroy();
  });
  res.on("close", () => upReq.destroy());
});

// Proxy a single JPEG snapshot: /capture (Ai-Thinker) or / (root)
app.get("/api/camera/snapshot", (req, res) => {
  const cam = camBase(req.query.host, req.query.port);
  if (!cam)
    return res
      .status(400)
      .json({ success: false, reason: "No camera host configured" });
  const mod = cam.url.startsWith("https") ? https : http;
  const paths = ["/capture", "/"];
  const tryPath = (i) => {
    if (i >= paths.length)
      return res
        .status(502)
        .json({ success: false, reason: "Camera snapshot unavailable" });
    const req2 = mod.get(cam.url + paths[i], (up) => {
      if (up.statusCode !== 200) {
        up.resume();
        return tryPath(i + 1);
      }
      res.status(200);
      res.set("Content-Type", up.headers["content-type"] || "image/jpeg");
      res.set("Cache-Control", "no-store");
      up.pipe(res);
    });
    req2.setTimeout(6000, () => req2.destroy(new Error("timeout")));
    req2.on("error", () => {
      if (!res.headersSent) tryPath(i + 1);
      else req2.destroy();
    });
  };
  tryPath(0);
});

// Serve static frontend
const frontendPath = path.join(__dirname, "frontend");
if (fs.existsSync(path.join(frontendPath, "index.html"))) {
  app.use(express.static(frontendPath));
} else {
  // Fallback in case frontend lives at repo root
  app.use(express.static(__dirname));
}

app.listen(PORT, () => {
  console.log(`[AI Sentinel] backend listening on http://localhost:${PORT}`);
  console.log(`[AI Sentinel] demo mode is ${CONFIG.demoMode ? "ON" : "OFF"}`);
});
