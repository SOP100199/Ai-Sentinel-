/**
 * assistant.js — AI Assistant with Voice + Energy Core + Silence Detection
 * Mobile  → Press & Hold (or auto-stop on silence)
 * Desktop → Click to start, auto-stop on silence (or Send button)
 */
(function () {
  const host = () => document.getElementById("page-assistant");
  window.Assistant = { render, onShow: refresh };

  const EXAMPLES = [
    "Start patrol",
    "Stop the rover",
    "Move forward",
    "Turn left",
    "Turn right",
    "Turn on the bed light",
    "Turn off the fan",
    "What is the rover status?",
    "What is the system status?",
  ];

  // ================= State =================
  let recognition = null;
  let isListening = false;
  let finalTranscript = "";
  let isAssistantSpeaking = false;

  // Silence detection
  let silenceTimer = null;
  const SILENCE_DELAY = 1600; // ms of silence before auto-send

  // Energy Core
  let coreScene, coreCamera, coreRenderer;
  let coreGroup, coreMesh, ring1, ring2, ring3;
  let coreAnimationId = null;
  let coreContainer = null;
  let coreTime = 0;

  // ================= Device Check =================
  function isMobile() {
    return (
      /Android|iPhone|iPad|iPod|Opera Mini|IEMobile|Mobile/i.test(
        navigator.userAgent,
      ) || window.matchMedia("(max-width: 768px)").matches
    );
  }

async function handleFinalTranscript(text) {
  setVoiceUI("PROCESSING", text);
  showCallUI(true);

  try {
    setVoiceUI("EXECUTING", text);

    const res = await fetch("/api/voice", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text,
        history: window.AppState.assistant.messages.slice(-6),
      }),
    });

    const data = await res.json();
    setVoiceUI(data.voiceState || "COMPLETED", data.message || "");

    // show in chat
    window.AppState.assistant.messages.push({ role: "user", text });
    window.AppState.assistant.messages.push({
      role: "ai",
      text: data.message || "Done.",
      route: data.mode || "ASSISTANT",
    });
    renderMessages();

    // speak short confirmation
    if (data.message) speakText(data.message);

  } catch (e) {
    setVoiceUI("ERROR", "Network error");
    toast.error("Voice command failed");
  } finally {
    setTimeout(() => showCallUI(false), 1200);
  }
}


  // voiceState: READY | LISTENING | PROCESSING | EXECUTING | COMPLETED | ERROR

  function setVoiceUI(state, detail = "") {
    const status = document.getElementById("callStatus");
    const transcript = document.getElementById("callTranscript");
    if (status) status.textContent = state;
    if (transcript && detail) transcript.textContent = detail;
  }
  // ================= Silence Helpers =================
  function resetSilenceTimer() {
    if (silenceTimer) clearTimeout(silenceTimer);

    silenceTimer = setTimeout(() => {
      if (isListening) {
        console.log("Silence detected → auto stop");
        stopListening();
      }
    }, SILENCE_DELAY);
  }

  function clearSilenceTimer() {
    if (silenceTimer) {
      clearTimeout(silenceTimer);
      silenceTimer = null;
    }
  }

  // ================= Speech Recognition =================
  function initSpeech() {
    const SpeechRecognition =
      window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      toast.error("Speech Recognition not supported");
      return null;
    }

    const recog = new SpeechRecognition();
    recog.continuous = false;
    recog.interimResults = true;
    recog.lang = "en-US";
    recog.maxAlternatives = 1;

    recog.onstart = () => {
      isListening = true;
      updateMicButton(true);
      showCallUI(true);

      const live = document.getElementById("callTranscript");
      if (live) live.textContent = "Listening...";

      const dbg = document.getElementById("speechDebug");
      if (dbg) dbg.textContent = "Speech started";

      resetSilenceTimer();
    };

    recog.onresult = (event) => {
      let interim = "";
      let finalText = "";

      for (let i = event.resultIndex; i < event.results.length; i++) {
        const transcript = event.results[i][0].transcript;
        if (event.results[i].isFinal) {
          finalText += transcript + " ";
        } else {
          interim += transcript;
        }
      }

      if (finalText.trim()) {
        finalTranscript += finalText;
      }

      const display = (finalTranscript + interim).trim();

      const live = document.getElementById("callTranscript");
      if (live) live.textContent = display || "Listening...";

      const dbg = document.getElementById("speechDebug");
      if (dbg) dbg.textContent = display ? `Heard: ${display}` : "Listening...";

      // User is speaking → reset silence timer
      resetSilenceTimer();
    };

    recog.onerror = (event) => {
      const dbg = document.getElementById("speechDebug");
      if (dbg) dbg.textContent = "Error: " + event.error;

      if (event.error === "not-allowed") {
        toast.error("Microphone permission denied");
        forceStop();
      }
    };

    recog.onend = () => {
      const dbg = document.getElementById("speechDebug");
      if (dbg) dbg.textContent += " | ended";

      // Restart while still in listening mode (helps mobile)
      if (isListening) {
        setTimeout(() => {
          if (isListening && recognition) {
            try {
              recognition.start();
            } catch (e) {}
          }
        }, 280);
      }
    };

    return recog;
  }

  function startListening() {
    if (isListening) return;

    if (!recognition) {
      recognition = initSpeech();
      if (!recognition) return;
    }

    finalTranscript = "";

    try {
      recognition.start();
    } catch (e) {
      console.error(e);
      toast.error("Could not start listening");
    }
  }

  function stopListening() {
    if (!isListening) return;

    clearSilenceTimer();
    isListening = false;
    updateMicButton(false);

    if (recognition) {
      try {
        recognition.stop();
      } catch (e) {}
    }

    setTimeout(() => {
      showCallUI(false);

      const text = finalTranscript.trim();
      if (text) {
        sendMessage(text);
      } else {
        toast.info("No speech detected");
      }

      finalTranscript = "";
    }, 400);
  }

  function forceStop() {
    clearSilenceTimer();
    isListening = false;
    updateMicButton(false);
    showCallUI(false);

    if (recognition) {
      try {
        recognition.stop();
      } catch (e) {}
    }

    finalTranscript = "";
  }

  // ================= Call UI =================
  function showCallUI(show) {
    let overlay = document.getElementById("callOverlay");

    if (show) {
      if (!overlay) {
        overlay = document.createElement("div");
        overlay.id = "callOverlay";
        overlay.className = "call-overlay";
        overlay.innerHTML = `
          <div class="call-card">
            <div class="call-avatar">
              <div id="particleCanvas" class="particle-canvas"></div>
            </div>
            <div class="call-status" id="callStatus">Listening...</div>
            <div class="call-transcript" id="callTranscript">Speak now</div>
            <div id="speechDebug" style="font-size:12px;color:#8b9bb4;margin:8px 0;min-height:18px;"></div>
            <button class="call-send-btn" id="callSendBtn">Send</button>
            <div class="call-hint">Stops automatically when you go silent</div>
          </div>
        `;
        document.body.appendChild(overlay);

        document.getElementById("callSendBtn").addEventListener("click", () => {
          stopListening();
        });
      }

      overlay.classList.add("active");
      initEnergyCore();
      startEnergyCoreAnimation();
    } else {
      if (overlay) {
        overlay.classList.remove("active");
        stopEnergyCoreAnimation();

        setTimeout(() => {
          if (overlay && !overlay.classList.contains("active")) {
            overlay.remove();
          }
        }, 300);
      }
    }
  }

  function updateMicButton(listening) {
    const mic = document.getElementById("micBtn");
    if (!mic) return;

    if (listening) {
      mic.classList.add("listening");
      mic.textContent = "🔴";
    } else {
      mic.classList.remove("listening");
      mic.textContent = "🎙";
    }
  }

  // ================= ENERGY CORE =================
  function initEnergyCore() {
    coreContainer = document.getElementById("particleCanvas");
    if (!coreContainer || coreRenderer) return;

    const width = 140;
    const height = 140;

    coreScene = new THREE.Scene();
    coreCamera = new THREE.PerspectiveCamera(50, width / height, 0.1, 100);
    coreCamera.position.z = 4.2;

    coreRenderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
    coreRenderer.setSize(width, height);
    coreRenderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    coreContainer.innerHTML = "";
    coreContainer.appendChild(coreRenderer.domElement);

    coreGroup = new THREE.Group();
    coreScene.add(coreGroup);

    // Core
    const coreGeom = new THREE.SphereGeometry(0.45, 32, 32);
    const coreMat = new THREE.MeshBasicMaterial({
      color: 0x35b6ff,
      transparent: true,
      opacity: 0.95,
    });
    coreMesh = new THREE.Mesh(coreGeom, coreMat);
    coreGroup.add(coreMesh);

    // Glow
    const glowGeom = new THREE.SphereGeometry(0.65, 32, 32);
    const glowMat = new THREE.MeshBasicMaterial({
      color: 0x35b6ff,
      transparent: true,
      opacity: 0.18,
    });
    coreGroup.add(new THREE.Mesh(glowGeom, glowMat));

    // Rings
    function makeRing(radius, color) {
      const geom = new THREE.TorusGeometry(radius, 0.025, 12, 80);
      const mat = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 0.85,
      });
      return new THREE.Mesh(geom, mat);
    }

    ring1 = makeRing(1.05, 0x35b6ff);
    ring1.rotation.x = Math.PI / 2.4;

    ring2 = makeRing(1.35, 0x7b5cff);
    ring2.rotation.x = Math.PI / 1.7;
    ring2.rotation.y = Math.PI / 5;

    ring3 = makeRing(1.65, 0x4fd1c5);
    ring3.rotation.x = Math.PI / 3.2;
    ring3.rotation.y = -Math.PI / 6;

    coreGroup.add(ring1);
    coreGroup.add(ring2);
    coreGroup.add(ring3);
  }

  function startEnergyCoreAnimation() {
    if (coreAnimationId) return;

    function animate() {
      coreAnimationId = requestAnimationFrame(animate);
      if (!coreGroup) return;

      coreTime += 0.016;

      const energy = isAssistantSpeaking ? 1.7 : 1.0;
      const pulse = 1 + Math.sin(coreTime * 3.2) * 0.07 * energy;

      if (coreMesh) {
        coreMesh.scale.set(pulse, pulse, pulse);
        coreMesh.material.color.setHex(
          isAssistantSpeaking ? 0xb57bff : 0x35b6ff,
        );
      }

      if (ring1) {
        ring1.rotation.z += 0.013 * energy;
        ring1.rotation.y += 0.004 * energy;
      }
      if (ring2) {
        ring2.rotation.z -= 0.011 * energy;
        ring2.rotation.x += 0.003 * energy;
      }
      if (ring3) {
        ring3.rotation.z += 0.009 * energy;
        ring3.rotation.y -= 0.005 * energy;
      }

      coreGroup.rotation.y += 0.003;
      coreGroup.rotation.x = Math.sin(coreTime * 0.6) * 0.08;

      coreRenderer.render(coreScene, coreCamera);
    }

    animate();
  }

  function stopEnergyCoreAnimation() {
    if (coreAnimationId) {
      cancelAnimationFrame(coreAnimationId);
      coreAnimationId = null;
    }
    if (coreRenderer) {
      coreRenderer.dispose();
      coreRenderer = null;
      coreGroup = null;
      coreMesh = null;
      ring1 = ring2 = ring3 = null;
    }
  }

  // ================= Browser TTS =================
  function speakText(text) {
    if (!window.speechSynthesis) return;
    window.speechSynthesis.cancel();

    const utter = new SpeechSynthesisUtterance(text);
    utter.rate = 1.0;
    utter.pitch = 1.05;
    utter.lang = "en-US";

    utter.onstart = () => {
      isAssistantSpeaking = true;
    };
    utter.onend = () => {
      isAssistantSpeaking = false;
    };

    window.speechSynthesis.speak(utter);
  }

  // ================= UI =================
  function render() {
    const el = host();
    el.innerHTML = `
      <div class="page-head">
        <div>
          <h1>Sentinel AI</h1>
          <div class="sub">Local Assistant · Ollama</div>
        </div>
        <div class="spacer">
          <span id="assistantRoute" class="route-chip">ROUTED AS —</span>
        </div>
      </div>

      <div class="chat" id="chat">
        <div class="chat-log" id="chatLog"></div>
        <div class="chat-input">
          <button class="mic-btn" id="micBtn" title="${isMobile() ? "Hold or tap to talk" : "Click to talk"}">🎙</button>
          <input id="chatText" type="text" placeholder="Type a command or question…" autocomplete="off" />
          <button class="btn primary" id="sendBtn">➤</button>
        </div>
      </div>

      <div class="panel" style="margin-top:16px">
        <div class="panel-head"><span class="panel-title">Suggested Commands</span></div>
        <div class="quick-actions" id="suggestions">
          ${EXAMPLES.map(
            (s) => `
            <button class="qa-btn" data-suggest="${UI.safe(s)}">
              <span class="qa-icon">✉</span>
              <span class="qa-label">${UI.safe(s)}</span>
            </button>`,
          ).join("")}
        </div>
        <div style="margin-top:12px;display:flex;gap:10px">
          <button class="btn ghost sm" id="clearChat">Clear conversation</button>
        </div>
      </div>
    `;

    renderMessages();
    wire();
  }

  function renderMessages() {
    const log = document.getElementById("chatLog");
    if (!log) return;
    log.innerHTML = "";
    window.AppState.assistant.messages.forEach((m) => {
      log.appendChild(buildMsgEl(m));
    });
    log.scrollTop = log.scrollHeight;
  }

  function buildMsgEl(m) {
    const div = document.createElement("div");
    div.className = "msg " + (m.role === "user" ? "user" : "ai");
    if (m.route && m.role === "ai") {
      const r = document.createElement("div");
      r.className = "msg-route";
      r.textContent = "ROUTED AS " + m.route;
      div.appendChild(r);
    }
    const p = document.createElement("div");
    p.textContent = m.text;
    div.appendChild(p);
    return div;
  }

  function wire() {
    const input = document.getElementById("chatText");
    const send = document.getElementById("sendBtn");
    const mic = document.getElementById("micBtn");
    const clear = document.getElementById("clearChat");

    if (!mic) return;

    function submit() {
      const text = input.value.trim();
      if (!text) return;
      sendMessage(text);
      input.value = "";
    }

    send.addEventListener("click", submit);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submit();
    });

    // Mic behaviour
    if (isMobile()) {
      // Tap or hold both work; silence will auto-stop
      mic.addEventListener(
        "touchstart",
        (e) => {
          e.preventDefault();
          if (!isListening) startListening();
        },
        { passive: false },
      );

      // Optional: still allow release to send early
      mic.addEventListener("touchend", (e) => {
        e.preventDefault();
        // do not force stop here — let silence detection handle it
      });
    } else {
      mic.addEventListener("click", () => {
        if (!isListening) startListening();
      });
    }

    if (clear) {
      clear.addEventListener("click", () => {
        window.AppState.assistant.messages = [];
        renderMessages();
        toast.info("Conversation cleared");
      });
    }

    const suggestions = document.getElementById("suggestions");
    if (suggestions) {
      suggestions.addEventListener("click", (e) => {
        const b = e.target.closest("[data-suggest]");
        if (b) sendMessage(b.dataset.suggest);
      });
    }
  }

  function sendMessage(text) {
    const s = window.AppState;

    s.assistant.messages.push({ role: "user", text });
    renderMessages();

    const log = document.getElementById("chatLog");
    const status = document.createElement("div");
    status.className = "msg ai typing";
    status.textContent = "Routing…";
    log.appendChild(status);
    log.scrollTop = log.scrollHeight;

    const chip = document.getElementById("assistantRoute");
    if (chip) chip.textContent = "ROUTING…";

    api
      .sendAssistantMessage(text, s.assistant.messages)
      .then((res) => {
        status.remove();
        const route = res.mode || "ASSISTANT";
        const reply = res.message || "No response.";

        s.assistant.messages.push({ role: "ai", text: reply, route });
        renderMessages();

        if (chip) chip.textContent = "ROUTED AS " + route;

        speakText(reply);

        if (res.activity) {
          s.activity.unshift(res.activity);
          EventBus.emit("activity:update", res.activity);
        }
        if (res.success) EventBus.emit("system:update", s);
      })
      .catch((e) => {
        status.remove();
        s.assistant.messages.push({
          role: "ai",
          text: "Sorry, an error occurred: " + (e.message || "network problem"),
        });
        renderMessages();
        if (chip) chip.textContent = "ROUTED AS —";
        toast.error("Command request failed");
      });
  }

  function refresh() {
    renderMessages();
  }

  EventBus.on("nav:page", (page) => {
    if (page === "assistant") {
      const el = host();
      if (!el.querySelector(".chat")) render();
      else renderMessages();
    }
  });

  render();
})();
