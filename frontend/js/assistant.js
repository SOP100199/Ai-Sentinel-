/**
 * assistant.js — AI Assistant with Smart Voice Input
 * Mobile  → Press & Hold
 * Desktop → Single Click (Toggle)
 */
(function () {
  const host = () => document.getElementById("page-assistant");
  window.Assistant = { render, onShow: refresh };
  // ===== 3D Particle Sphere =====
  let particleScene, particleCamera, particleRenderer, particleSystem;
  let particleAnimationId = null;
  let particleContainer = null;
  let currentVolume = 0;
  let isAssistantSpeaking = false;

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

  let recognition = null;
  let isListening = false;
  let finalTranscript = "";

  // ================= Device Detection =================
  function isMobile() {
    return (
      /Android|iPhone|iPad|iPod|Opera Mini|IEMobile|Mobile/i.test(
        navigator.userAgent,
      ) || window.matchMedia("(max-width: 768px)").matches
    );
  }

  // ================= Speech Recognition =================
function initSpeech() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    toast.error("Speech Recognition not supported");
    return null;
  }

  const recog = new SpeechRecognition();

  // Mobile-friendly settings
  recog.continuous = false;
  recog.interimResults = true;
  recog.maxAlternatives = 1;
  recog.lang = "en-US";

  recog.onstart = () => {
    isListening = true;
    updateMicButton(true);
    showCallUI(true);

    const dbg = document.getElementById("speechDebug");
    if (dbg) dbg.textContent = "Listening... please speak";
    
    const live = document.getElementById("callTranscript");
    if (live) live.textContent = "Listening...";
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
    // Do NOT auto-restart aggressively
    // Just mark that recognition stopped
    const dbg = document.getElementById("speechDebug");
    if (dbg && isListening) {
      dbg.textContent += " (waiting)";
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
    console.error("Start error:", e);
    toast.error("Could not start voice recognition");
  }
}

  function stopListening() {
    if (!isListening) return;

    isListening = false;
    updateMicButton(false);

    // Stop recognition first
    if (recognition) {
      try {
        recognition.stop();
      } catch (e) {}
    }

    // Small delay to allow final transcript to arrive
    setTimeout(() => {
      showCallUI(false);

      let text = finalTranscript.trim();

      // Fallback: also check the live transcript element
      const live = document.getElementById("callTranscript");
      if ((!text || text.length < 2) && live) {
        const liveText = live.textContent.trim();
        if (
          liveText &&
          liveText !== "Speak now" &&
          liveText !== "Listening..."
        ) {
          text = liveText;
        }
      }

      if (text && text.length > 1) {
        console.log("Sending:", text);
        sendMessage(text);
      } else {
        toast.info("No speech detected");
      }

      finalTranscript = "";
    }, 350); // important delay
  }

  function forceStop() {
    isListening = false;
    updateMicButton(false);
    showCallUI(false);
    if (recognition) {
      try {
        recognition.stop();
      } catch (_) {}
    }
  }

  function toggleListening() {
    if (isListening) {
      stopListening();
    } else {
      startListening();
    }
  }

  // ================= Call UI + Spectrum =================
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
    
    <div id="speechDebug" style="font-size:12px; color:#8b9bb4; margin:10px 0; min-height:40px;">
      Waiting for speech...
    </div>

    <button class="call-send-btn" id="callSendBtn">Send</button>
    <div class="call-hint">Release or click Send when finished</div>
  </div>
`;
        document.body.appendChild(overlay);

        document.getElementById("callSendBtn").addEventListener("click", () => {
          stopListening();
        });
      }

      overlay.classList.add("active");
      initParticleSphere();
      startParticleAnimation();
      startVolumeDetection();
    } else {
      if (overlay) {
        overlay.classList.remove("active");
        stopParticleAnimation();
        stopVolumeDetection();
        setTimeout(() => {
          if (overlay && !overlay.classList.contains("active")) {
            overlay.remove();
          }
        }, 300);
      }
    }
  }

  // ================= 3D Particle Sphere =================
  function initParticleSphere() {
    particleContainer = document.getElementById("particleCanvas");
    if (!particleContainer || particleRenderer) return;

    const width = 140;
    const height = 140;

    particleScene = new THREE.Scene();
    particleCamera = new THREE.PerspectiveCamera(50, width / height, 0.1, 100);
    particleCamera.position.z = 3.2;

    particleRenderer = new THREE.WebGLRenderer({
      alpha: true,
      antialias: true,
    });
    particleRenderer.setSize(width, height);
    particleRenderer.setPixelRatio(window.devicePixelRatio);
    particleContainer.innerHTML = "";
    particleContainer.appendChild(particleRenderer.domElement);

    // Create particles
    const particleCount = 600;
    const positions = new Float32Array(particleCount * 3);
    const radii = [];

    for (let i = 0; i < particleCount; i++) {
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      const r = 1.1;

      positions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
      positions[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta);
      positions[i * 3 + 2] = r * Math.cos(phi);

      radii.push(r);
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.userData = { radii };

    const material = new THREE.PointsMaterial({
      color: 0x35b6ff,
      size: 0.035,
      transparent: true,
      opacity: 0.85,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });

    particleSystem = new THREE.Points(geometry, material);
    particleScene.add(particleSystem);
  }

  function startParticleAnimation() {
    if (particleAnimationId) return;

    function animate() {
      particleAnimationId = requestAnimationFrame(animate);

      if (!particleSystem) return;

      const positions = particleSystem.geometry.attributes.position.array;
      const radii = particleSystem.geometry.userData.radii;
      const time = Date.now() * 0.001;

      // Voice reaction
      const targetScale = isAssistantSpeaking
        ? 1.15 + currentVolume * 0.8
        : 1.0 + currentVolume * 1.4;

      for (let i = 0; i < positions.length; i += 3) {
        const idx = i / 3;
        const baseR = radii[idx];
        const noise = Math.sin(time * 2 + idx) * 0.03 * (currentVolume + 0.2);
        const r = baseR * targetScale + noise;

        const x = positions[i];
        const y = positions[i + 1];
        const z = positions[i + 2];
        const len = Math.sqrt(x * x + y * y + z * z) || 1;

        positions[i] = (x / len) * r;
        positions[i + 1] = (y / len) * r;
        positions[i + 2] = (z / len) * r;
      }

      particleSystem.geometry.attributes.position.needsUpdate = true;
      particleSystem.rotation.y += 0.003 + currentVolume * 0.02;
      particleSystem.rotation.x += 0.001;

      // Color change
      if (isAssistantSpeaking) {
        particleSystem.material.color.setHex(0xb57bff); // Purple when AI speaks
      } else {
        particleSystem.material.color.setHex(0x35b6ff); // Blue when user speaks
      }

      particleRenderer.render(particleScene, particleCamera);
    }

    animate();
  }

  function stopParticleAnimation() {
    if (particleAnimationId) {
      cancelAnimationFrame(particleAnimationId);
      particleAnimationId = null;
    }
    if (particleRenderer) {
      particleRenderer.dispose();
      particleRenderer = null;
      particleSystem = null;
    }
  }

  // ================= Real Microphone Volume =================
  let audioContext = null;
  let analyser = null;
  let micStream = null;
  let volumeInterval = null;

  async function startVolumeDetection() {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      audioContext = new (window.AudioContext || window.webkitAudioContext)();
      const source = audioContext.createMediaStreamSource(micStream);
      analyser = audioContext.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);

      const dataArray = new Uint8Array(analyser.frequencyBinCount);

      volumeInterval = setInterval(() => {
        analyser.getByteFrequencyData(dataArray);
        let sum = 0;
        for (let i = 0; i < dataArray.length; i++) sum += dataArray[i];
        currentVolume = Math.min(1, (sum / dataArray.length / 256) * 3.5);
      }, 40);
    } catch (e) {
      console.error("Volume detection error:", e);
    }
  }

  function stopVolumeDetection() {
    if (volumeInterval) {
      clearInterval(volumeInterval);
      volumeInterval = null;
    }
    if (micStream) {
      micStream.getTracks().forEach((t) => t.stop());
      micStream = null;
    }
    if (audioContext) {
      audioContext.close();
      audioContext = null;
    }
    currentVolume = 0;
  }

  function animateSpectrum(start) {
    const bars = document.querySelectorAll("#spectrum .bar");
    bars.forEach((bar, i) => {
      if (start) {
        bar.style.animation = `spectrumJump 0.75s ease-in-out ${i * 0.05}s infinite alternate`;
      } else {
        bar.style.animation = "none";
      }
    });
  }

  function updateMicButton(listening) {
    const mic = document.getElementById("micBtn");
    if (!mic) return;
    if (listening) {
      mic.classList.add("listening");
      mic.textContent = "🔴";
      mic.title = isMobile() ? "Release to send" : "Click to stop";
    } else {
      mic.classList.remove("listening");
      mic.textContent = "🎙";
      mic.title = isMobile() ? "Hold to talk" : "Click to talk";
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

  // ================= UI Render =================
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
          <button class="mic-btn" id="micBtn" title="${isMobile() ? "Hold to talk" : "Click to talk"}">🎙</button>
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

    // ===== Microphone Behavior =====
    if (isMobile()) {
      // Mobile → Press & Hold
      mic.addEventListener(
        "touchstart",
        (e) => {
          e.preventDefault();
          startListening();
        },
        { passive: false },
      );

      mic.addEventListener("touchend", (e) => {
        e.preventDefault();
        stopListening();
      });

      mic.addEventListener("touchcancel", stopListening);
    } else {
      // Desktop → Single Click Toggle
      mic.addEventListener("click", () => {
        if (!isListening) {
          startListening();
        }
      });
    }

    clear.addEventListener("click", () => {
      window.AppState.assistant.messages = [];
      renderMessages();
      toast.info("Conversation cleared");
    });

    document.getElementById("suggestions").addEventListener("click", (e) => {
      const b = e.target.closest("[data-suggest]");
      if (b) sendMessage(b.dataset.suggest);
    });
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

        // Speak the reply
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
