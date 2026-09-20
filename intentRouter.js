/**
 * intentRouter.js — Deterministic + LLM hybrid intent system
 * for AI Sentinel / MechX4
 */

const NUMBER_WORDS = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  twenty: 20, thirty: 30, forty: 40, fifty: 50,
  sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  hundred: 100,
};

function preprocess(text) {
  if (!text) return "";
  let t = String(text).toLowerCase().trim();

  // common STT fixes
  t = t
    .replace(/[.,!?]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\bturn the lights?\b/g, "turn lights")
    .replace(/\bswitch the lights?\b/g, "switch lights")
    .replace(/\bplease\b/g, "")
    .replace(/\bcan you\b/g, "")
    .replace(/\bcould you\b/g, "")
    .replace(/\bi want you to\b/g, "")
    .trim();

  return t;
}

function extractSpeed(text) {
  // "50%", "50 percent", "fifty percent", "speed 60"
  let m = text.match(/(\d{1,3})\s*%/);
  if (m) return Math.min(100, Number(m[1]));

  m = text.match(/(\d{1,3})\s*percent/);
  if (m) return Math.min(100, Number(m[1]));

  m = text.match(/(?:speed|to|at)\s+(\d{1,3})\b/);
  if (m) return Math.min(100, Number(m[1]));

  // word numbers (simple)
  for (const [word, val] of Object.entries(NUMBER_WORDS)) {
    if (text.includes(word + " percent") || text.includes(word + " %")) {
      return val;
    }
  }
  return null;
}

function extractLightTarget(text) {
  if (text.includes("study")) return "STUDY";
  if (text.includes("bed") || text.includes("bedroom")) return "BED";
  if (text.includes("room")) return "ROOM";
  return "ROOM"; // default
}

/**
 * Fast deterministic matcher
 * Returns null if not confident
 */
function matchDeterministic(text, context = {}) {
  const t = preprocess(text);

  // ========== HIGHEST PRIORITY: STOP ==========
  if (
    t === "stop" ||
    t.includes("stop everything") ||
    t.includes("stop the robot") ||
    t.includes("emergency stop") ||
    t.includes("cancel everything") ||
    t.includes("stop all") ||
    t.includes("halt")
  ) {
    return {
      type: "command",
      intent: "STOP_ALL",
      target: "SYSTEM",
      parameters: {},
      confidence: 1.0,
      source: "deterministic",
    };
  }

  // ========== MOVEMENT ==========
  if (
    t.includes("forward") ||
    t.includes("go straight") ||
    t.includes("move ahead") ||
    t.includes("drive forward") ||
    t === "go" ||
    t.includes("move forward")
  ) {
    const speed = extractSpeed(t);
    return {
      type: "command",
      intent: "MOVE_FORWARD",
      target: "ROVER",
      parameters: speed != null ? { speed } : {},
      confidence: 0.95,
      source: "deterministic",
    };
  }

  if (
    t.includes("backward") ||
    t.includes("reverse") ||
    t.includes("move back") ||
    t.includes("go back")
  ) {
    const speed = extractSpeed(t);
    return {
      type: "command",
      intent: "MOVE_BACKWARD",
      target: "ROVER",
      parameters: speed != null ? { speed } : {},
      confidence: 0.95,
      source: "deterministic",
    };
  }

  if (t.includes("turn left") || t.includes("go left") || t.includes("take a left") || t === "left") {
    return {
      type: "command",
      intent: "TURN_LEFT",
      target: "ROVER",
      parameters: {},
      confidence: 0.95,
      source: "deterministic",
    };
  }

  if (t.includes("turn right") || t.includes("go right") || t.includes("take a right") || t === "right") {
    return {
      type: "command",
      intent: "TURN_RIGHT",
      target: "ROVER",
      parameters: {},
      confidence: 0.95,
      source: "deterministic",
    };
  }

  // ========== PATROL / SENTINEL ==========
  if (
    t.includes("start patrol") ||
    t.includes("begin patrol") ||
    t.includes("start security") ||
    t.includes("activate sentinel") ||
    t.includes("start watching") ||
    t.includes("keep an eye") ||
    t.includes("start sentinel") ||
    t.includes("watch the room")
  ) {
    return {
      type: "command",
      intent: "START_SENTINEL",
      target: "SYSTEM",
      parameters: {},
      confidence: 0.95,
      source: "deterministic",
    };
  }

  if (
    t.includes("stop patrol") ||
    t.includes("stop security") ||
    t.includes("stop watching") ||
    t.includes("stop sentinel")
  ) {
    return {
      type: "command",
      intent: "STOP_SENTINEL",
      target: "SYSTEM",
      parameters: {},
      confidence: 0.95,
      source: "deterministic",
    };
  }

  // ========== SPEED ==========
  if (
    t.includes("speed") ||
    t.includes("slow down") ||
    t.includes("speed up") ||
    t.includes("run at")
  ) {
    const speed = extractSpeed(t);
    if (speed != null) {
      return {
        type: "command",
        intent: "SET_SPEED",
        target: "ROVER",
        parameters: { speed },
        confidence: 0.9,
        source: "deterministic",
      };
    }
  }

  // ========== LIGHTS ==========
  const isLightOn =
    (t.includes("light") || t.includes("lights")) &&
    (t.includes("on") || t.includes("turn on") || t.includes("switch on"));

  const isLightOff =
    (t.includes("light") || t.includes("lights")) &&
    (t.includes("off") || t.includes("turn off") || t.includes("switch off"));

  if (isLightOn) {
    const target = extractLightTarget(t);
    let intent = "LIGHT_ON";
    if (target === "STUDY") intent = "STUDY_LIGHT_ON";
    if (target === "BED") intent = "BED_LIGHT_ON";
    return {
      type: "command",
      intent,
      target,
      parameters: {},
      confidence: 0.9,
      source: "deterministic",
    };
  }

  if (isLightOff) {
    const target = extractLightTarget(t);
    let intent = "LIGHT_OFF";
    if (target === "STUDY") intent = "STUDY_LIGHT_OFF";
    if (target === "BED") intent = "BED_LIGHT_OFF";
    return {
      type: "command",
      intent,
      target,
      parameters: {},
      confidence: 0.9,
      source: "deterministic",
    };
  }

  // ========== MODE ==========
  if (t.includes("manual control") || t.includes("manual mode") || t.includes("take manual")) {
    return {
      type: "command",
      intent: "MODE_MANUAL",
      target: "SYSTEM",
      parameters: {},
      confidence: 0.9,
      source: "deterministic",
    };
  }

  if (t.includes("iot mode") || t.includes("control the lights") || t.includes("device mode")) {
    return {
      type: "command",
      intent: "MODE_IOT",
      target: "SYSTEM",
      parameters: {},
      confidence: 0.85,
      source: "deterministic",
    };
  }

  if (t.includes("assistant mode") || t.includes("companion mode")) {
    return {
      type: "command",
      intent: "MODE_ASSISTANT",
      target: "SYSTEM",
      parameters: {},
      confidence: 0.9,
      source: "deterministic",
    };
  }

  // ========== STATUS ==========
  if (
    t.includes("system status") ||
    t.includes("rover status") ||
    t.includes("what is the status") ||
    t === "status"
  ) {
    return {
      type: "command",
      intent: "STATUS",
      target: "SYSTEM",
      parameters: {},
      confidence: 0.85,
      source: "deterministic",
    };
  }

  // Context follow-ups (simple)
  if (context.lastIntent) {
    if ((t === "turn it off" || t === "switch it off" || t === "turn off") && context.lastIntent.includes("LIGHT_ON")) {
      const offIntent = context.lastIntent.replace("_ON", "_OFF");
      return {
        type: "command",
        intent: offIntent,
        target: context.lastTarget || "ROOM",
        parameters: {},
        confidence: 0.8,
        source: "context",
      };
    }
    if ((t === "turn it on" || t === "switch it on") && context.lastIntent.includes("LIGHT_OFF")) {
      const onIntent = context.lastIntent.replace("_OFF", "_ON");
      return {
        type: "command",
        intent: onIntent,
        target: context.lastTarget || "ROOM",
        parameters: {},
        confidence: 0.8,
        source: "context",
      };
    }
    if ((t.startsWith("make it ") || t.startsWith("set it to ")) && context.lastIntent === "SET_SPEED") {
      const speed = extractSpeed(t);
      if (speed != null) {
        return {
          type: "command",
          intent: "SET_SPEED",
          target: "ROVER",
          parameters: { speed },
          confidence: 0.8,
          source: "context",
        };
      }
    }
  }

  return null; // not confident → go to LLM
}

/**
 * Build LLM prompt for intent extraction
 */
function buildIntentPrompt(text, systemState = {}) {
  return `You are the intent classifier for AI Sentinel robot.
Return ONLY valid JSON. No markdown. No explanation.

Supported intents:
MOVE_FORWARD, MOVE_BACKWARD, TURN_LEFT, TURN_RIGHT, STOP, STOP_ALL,
START_SENTINEL, STOP_SENTINEL, SET_SPEED,
LIGHT_ON, LIGHT_OFF, STUDY_LIGHT_ON, STUDY_LIGHT_OFF, BED_LIGHT_ON, BED_LIGHT_OFF,
MODE_MANUAL, MODE_IOT, MODE_ASSISTANT, STATUS, CHECK_CAMERA, CHECK_SECURITY

If it is a normal question (not a robot command), return:
{"type":"chat"}

If unclear, return:
{"type":"ambiguous","message":"clarification question"}

If command, return:
{"type":"command","intent":"INTENT_NAME","target":"ROOM|STUDY|BED|ROVER|SYSTEM","parameters":{"speed":number optional}}

Current mode: ${systemState.mode || "ASSISTANT"}
User said: "${text}"

JSON:`;
}

/**
 * Validate LLM output against allow-list
 */
const ALLOWED_INTENTS = new Set([
  "MOVE_FORWARD", "MOVE_BACKWARD", "TURN_LEFT", "TURN_RIGHT",
  "STOP", "STOP_ALL", "START_SENTINEL", "STOP_SENTINEL", "SET_SPEED",
  "LIGHT_ON", "LIGHT_OFF", "STUDY_LIGHT_ON", "STUDY_LIGHT_OFF",
  "BED_LIGHT_ON", "BED_LIGHT_OFF",
  "MODE_MANUAL", "MODE_IOT", "MODE_ASSISTANT",
  "STATUS", "CHECK_CAMERA", "CHECK_SECURITY",
]);

function validateIntent(obj) {
  if (!obj || typeof obj !== "object") return { type: "chat" };

  if (obj.type === "chat") return { type: "chat" };
  if (obj.type === "ambiguous") {
    return {
      type: "ambiguous",
      message: obj.message || "Could you clarify that?",
    };
  }

  if (obj.type === "command") {
    const intent = String(obj.intent || "").toUpperCase();
    if (!ALLOWED_INTENTS.has(intent)) {
      return { type: "chat" }; // reject unknown
    }
    return {
      type: "command",
      intent,
      target: obj.target || "SYSTEM",
      parameters: obj.parameters || {},
      confidence: 0.75,
      source: "llm",
    };
  }

  return { type: "chat" };
}

/**
 * Map intent → hardware / backend command token
 */
function intentToCommand(intentObj) {
  const map = {
    MOVE_FORWARD: "FORWARD",
    MOVE_BACKWARD: "REVERSE",
    TURN_LEFT: "LEFT",
    TURN_RIGHT: "RIGHT",
    STOP: "STOP",
    STOP_ALL: "STOP_ALL",
    START_SENTINEL: "START_PATROL",
    STOP_SENTINEL: "STOP_PATROL",
    SET_SPEED: "SET_SPEED",
    LIGHT_ON: "LIGHTS_ON",
    LIGHT_OFF: "LIGHTS_OFF",
    STUDY_LIGHT_ON: "STUDY_LIGHT_ON",
    STUDY_LIGHT_OFF: "STUDY_LIGHT_OFF",
    BED_LIGHT_ON: "BED_LIGHT_ON",
    BED_LIGHT_OFF: "BED_LIGHT_OFF",
    MODE_MANUAL: "MODE_MANUAL",
    MODE_IOT: "MODE_IOT",
    MODE_ASSISTANT: "MODE_COMPANION",
    STATUS: "STATUS",
  };

  const cmd = map[intentObj.intent] || intentObj.intent;
  const result = { command: cmd };

  if (intentObj.parameters?.speed != null) {
    // percent → PWM 0-255
    const pct = Math.min(100, Math.max(0, Number(intentObj.parameters.speed)));
    result.speed = Math.round((pct / 100) * 255);
  }

  return result;
}

/**
 * Short voice confirmation messages
 */
function confirmationMessage(intentObj, success, reason) {
  if (!success) {
    return reason || "I couldn't complete that command.";
  }

  const i = intentObj.intent;
  const p = intentObj.parameters || {};

  const messages = {
    MOVE_FORWARD: "Moving forward.",
    MOVE_BACKWARD: "Moving backward.",
    TURN_LEFT: "Turning left.",
    TURN_RIGHT: "Turning right.",
    STOP: "Stopped.",
    STOP_ALL: "Everything stopped.",
    START_SENTINEL: "Starting Sentinel patrol.",
    STOP_SENTINEL: "Patrol stopped.",
    SET_SPEED: p.speed != null ? `Speed set to ${p.speed} percent.` : "Speed updated.",
    LIGHT_ON: "Room lights are on.",
    LIGHT_OFF: "Room lights are off.",
    STUDY_LIGHT_ON: "Study light is on.",
    STUDY_LIGHT_OFF: "Study light is off.",
    BED_LIGHT_ON: "Bed light is on.",
    BED_LIGHT_OFF: "Bed light is off.",
    MODE_MANUAL: "Switched to manual control.",
    MODE_IOT: "Switched to IoT mode.",
    MODE_ASSISTANT: "Switched to assistant mode.",
    STATUS: "Status check complete.",
  };

  return messages[i] || "Done.";
}

module.exports = {
  preprocess,
  matchDeterministic,
  buildIntentPrompt,
  validateIntent,
  intentToCommand,
  confirmationMessage,
};