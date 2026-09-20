/**
 * sentinel.js — Sentinel Rover control page
 * Manual drive + speed + patrol + telemetry + YOLO stream
 */
(function () {
  const host = () => document.getElementById("page-sentinel");
  window.Sentinel = { render, onShow: refresh };

  let currentSpeedPercent = 70; // 0-100

  // Vision stream URL (same PC as vision_service.py)
  // Later you can switch to: "/api/vision/stream"
  const VISION_STREAM_URL = "/api/vision/stream";

  // ===================== RENDER =====================
  function render() {
    const el = host();
    if (!el) return;

    el.innerHTML = `
      <div class="page-head">
        <div>
          <h1>Sentinel Rover</h1>
          <div class="sub">ESP32 · L298N · Manual + Patrol · YOLO</div>
        </div>
        <div class="spacer">
          <span class="route-chip" id="roverModeChip">MODE —</span>
          <span class="route-chip" id="roverMotionChip">STOP</span>
        </div>
      </div>

      <div class="sentinel-grid">
        <!-- LEFT: Camera / Stream -->
        <div class="panel">
          <div class="panel-head">
            <span class="panel-title">Camera</span>
            <div style="display:flex;gap:8px">
              <button class="btn ghost sm" id="btnRefreshStream">Refresh</button>
              <button class="btn ghost sm" id="btnFullscreen">Fullscreen</button>
              <button class="btn ghost sm" id="btnSnapshot">Snapshot</button>
            </div>
          </div>
          <div class="camera-box">
            <div class="camera-placeholder" id="cameraPlaceholder">
              <div class="cam-icon">📷</div>
              <div>NO LIVE STREAM</div>
              <div class="cam-hint">Starting vision stream…</div>
            </div>
            <img id="roverStream" class="camera-stream hidden" alt="Rover camera" />
          </div>
        </div>

        <!-- RIGHT: Controls -->
        <div class="panel">
          <div class="panel-head">
            <span class="panel-title">Drive Controls</span>
          </div>

          <div class="dpad">
            <button class="dpad-btn dpad-up" data-cmd="FORWARD" title="Forward">▲</button>
            <button class="dpad-btn dpad-left" data-cmd="LEFT" title="Left">◀</button>
            <button class="dpad-btn dpad-stop" data-cmd="STOP" title="Stop">■</button>
            <button class="dpad-btn dpad-right" data-cmd="RIGHT" title="Right">▶</button>
            <button class="dpad-btn dpad-down" data-cmd="REVERSE" title="Reverse">▼</button>
          </div>

          <div class="speed-block">
            <div class="speed-label">
              <span>Speed</span>
              <span id="speedValue">${currentSpeedPercent}%</span>
            </div>
            <input type="range" id="speedSlider" min="0" max="100" value="${currentSpeedPercent}" />
          </div>

          <div class="action-row">
            <button class="btn primary" id="btnStartPatrol">▶ Start Patrol</button>
            <button class="btn ghost" id="btnStopPatrol">■ Stop Patrol</button>
          </div>

          <div class="action-row" style="margin-top:10px">
            <button class="btn danger" id="btnEmergency">● EMERGENCY STOP</button>
          </div>
        </div>

        <!-- Telemetry -->
        <div class="panel telemetry-panel">
          <div class="panel-head">
            <span class="panel-title">Telemetry</span>
          </div>
          <div class="telemetry-grid">
            <div class="tele-item">
              <div class="tele-label">Distance</div>
              <div class="tele-value" id="teleDistance">-- cm</div>
            </div>
            <div class="tele-item">
              <div class="tele-label">Motion</div>
              <div class="tele-value" id="teleMotion">STOP</div>
            </div>
            <div class="tele-item">
              <div class="tele-label">Speed</div>
              <div class="tele-value" id="teleSpeed">70%</div>
            </div>
            <div class="tele-item">
              <div class="tele-label">Patrol</div>
              <div class="tele-value" id="telePatrol">OFF</div>
            </div>
            <div class="tele-item">
              <div class="tele-label">ESP32</div>
              <div class="tele-value" id="teleEsp">--</div>
            </div>
            <div class="tele-item">
              <div class="tele-label">Mode</div>
              <div class="tele-value" id="teleMode">--</div>
            </div>
          </div>
        </div>
      </div>
    `;

    wire();
    refresh();
    showVisionStream();
  }

  // ===================== CAMERA / YOLO STREAM =====================
  function showVisionStream() {
    const img = document.getElementById("roverStream");
    const ph = document.getElementById("cameraPlaceholder");
    if (!img) return;

    if (ph) {
      const hint = ph.querySelector(".cam-hint");
      if (hint) hint.textContent = "Connecting to vision service…";
    }

    img.onload = function () {
      img.classList.remove("hidden");
      if (ph) ph.classList.add("hidden");
    };

    img.onerror = function () {
      img.classList.add("hidden");
      if (ph) {
        ph.classList.remove("hidden");
        const hint = ph.querySelector(".cam-hint");
        if (hint) {
          hint.textContent =
            "Vision offline — run vision_service.py (http://127.0.0.1:5001/stream)";
        }
      }
    };

    // Cache-bust so refresh works
    img.src = VISION_STREAM_URL + "?" + Date.now();
  }

  function wireCameraButtons() {
    const img = document.getElementById("roverStream");

    const btnRefresh = document.getElementById("btnRefreshStream");
    if (btnRefresh) {
      btnRefresh.addEventListener("click", () => {
        showVisionStream();
        if (window.toast) toast.info("Refreshing stream…");
      });
    }

    const btnFs = document.getElementById("btnFullscreen");
    if (btnFs && img) {
      btnFs.addEventListener("click", () => {
        if (img.requestFullscreen) {
          img.requestFullscreen().catch(() => {});
        } else if (img.webkitRequestFullscreen) {
          img.webkitRequestFullscreen();
        }
      });
    }

    const btnSnap = document.getElementById("btnSnapshot");
    if (btnSnap && img) {
      btnSnap.addEventListener("click", () => {
        try {
          if (img.classList.contains("hidden") || !img.naturalWidth) {
            if (window.toast) toast.error("No stream to capture");
            return;
          }
          const c = document.createElement("canvas");
          c.width = img.naturalWidth || 640;
          c.height = img.naturalHeight || 480;
          c.getContext("2d").drawImage(img, 0, 0);
          const a = document.createElement("a");
          a.href = c.toDataURL("image/jpeg", 0.92);
          a.download = "sentinel-snapshot-" + Date.now() + ".jpg";
          a.click();
        } catch (e) {
          console.error(e);
          if (window.toast) toast.error("Snapshot failed");
        }
      });
    }
  }

  // ===================== WIRE EVENTS =====================
  function wire() {
      // ---- Direction pad: invert L/R + press-and-hold ----
    function mapDirectionCmd(raw) {
      // Fix inverted left/right on the robot
      if (raw === "LEFT") return "RIGHT";
      if (raw === "RIGHT") return "LEFT";
      return raw;
    }

    function isHoldDriveCmd(cmd) {
      return ["FORWARD", "REVERSE", "LEFT", "RIGHT"].includes(cmd);
    }

    function bindHoldButton(btn) {
      const raw = btn.dataset.cmd;
      if (!raw) return;

      // STOP stays click-only
      if (raw === "STOP") {
        btn.addEventListener("click", (e) => {
          e.preventDefault();
          sendRoverCommand("STOP");
        });
        return;
      }

      if (!isHoldDriveCmd(raw)) return;

      let held = false;

      const start = (e) => {
        e.preventDefault();
        if (held) return;
        held = true;
        btn.classList.add("active");
        sendRoverCommand(mapDirectionCmd(raw));
      };

      const end = (e) => {
        if (e) e.preventDefault();
        if (!held) return;
        held = false;
        btn.classList.remove("active");
        sendRoverCommand("STOP");
      };

      // Mouse
      btn.addEventListener("mousedown", start);
      btn.addEventListener("mouseup", end);
      btn.addEventListener("mouseleave", end);

      // Touch
      btn.addEventListener("touchstart", start, { passive: false });
      btn.addEventListener("touchend", end, { passive: false });
      btn.addEventListener("touchcancel", end, { passive: false });

      // Avoid context menu on long-press (mobile)
      btn.addEventListener("contextmenu", (e) => e.preventDefault());
    }

    document.querySelectorAll(".dpad-btn").forEach(bindHoldButton);

    const slider = document.getElementById("speedSlider");
    const speedValue = document.getElementById("speedValue");

    if (slider) {
      slider.addEventListener("input", () => {
        currentSpeedPercent = Number(slider.value);
        if (speedValue) speedValue.textContent = currentSpeedPercent + "%";
        const teleSpeed = document.getElementById("teleSpeed");
        if (teleSpeed) teleSpeed.textContent = currentSpeedPercent + "%";
      });

      slider.addEventListener("change", () => {
        const pwm = Math.round((currentSpeedPercent / 100) * 255);
        sendRoverCommand("SET_SPEED", pwm);
      });
    }

    const btnStart = document.getElementById("btnStartPatrol");
    const btnStop = document.getElementById("btnStopPatrol");
    if (btnStart) {
      btnStart.addEventListener("click", () => sendRoverCommand("START_PATROL"));
    }
    if (btnStop) {
      btnStop.addEventListener("click", () => sendRoverCommand("STOP_PATROL"));
    }

    const btnEmergency = document.getElementById("btnEmergency");
    if (btnEmergency) {
      btnEmergency.addEventListener("click", () => {
        sendRoverCommand("STOP_ALL");
        if (window.toast) toast.error("Emergency Stop triggered");
      });
    }

    wireCameraButtons();
  }

  // ===================== SEND COMMAND =====================
  function sendRoverCommand(command, speed = null) {
    const payload = { command };

    if (["FORWARD", "REVERSE", "LEFT", "RIGHT"].includes(command)) {
      payload.speed = Math.round((currentSpeedPercent / 100) * 255);
    }

    if (command === "SET_SPEED" && speed !== null) {
      payload.speed = speed;
    }

    if (!window.api || typeof api.sendCommand !== "function") {
      console.error("api.sendCommand missing");
      if (window.toast) toast.error("API not ready");
      return;
    }

    api
      .sendCommand(payload)
      .then((res) => {
        if (res.success) {
          if (command === "START_PATROL") {
            updateTelemetry({ motion: "PATROL", patrol: true });
          } else if (
            command === "STOP_PATROL" ||
            command === "STOP" ||
            command === "STOP_ALL"
          ) {
            updateTelemetry({ motion: "STOP", patrol: false });
          } else if (["FORWARD", "REVERSE", "LEFT", "RIGHT"].includes(command)) {
            updateTelemetry({ motion: command });
          }
        } else {
          if (window.toast) toast.error(res.reason || "Command failed");
        }
      })
      .catch((e) => {
        if (window.toast) toast.error("Failed to send command");
        console.error(e);
      });
  }

  // ===================== TELEMETRY / STATE =====================
  function updateTelemetry(data = {}) {
    const s = window.AppState || {};

    const distance = data.distance ?? s.rover?.distance ?? "--";
    const motion = data.motion ?? s.rover?.state ?? s.rover?.motion ?? "STOP";
    const patrol = data.patrol ?? s.rover?.patrol ?? false;
    const mode = data.mode ?? s.mode ?? "--";
    const esp = s.esp32?.online ? "ONLINE" : "OFFLINE";

    const el = (id) => document.getElementById(id);

    if (el("teleDistance")) {
      el("teleDistance").textContent =
        distance + (distance !== "--" ? " cm" : "");
    }
    if (el("teleMotion")) el("teleMotion").textContent = motion;
    if (el("teleSpeed")) el("teleSpeed").textContent = currentSpeedPercent + "%";
    if (el("telePatrol")) el("telePatrol").textContent = patrol ? "ACTIVE" : "OFF";
    if (el("teleEsp")) el("teleEsp").textContent = esp;
    if (el("teleMode")) el("teleMode").textContent = mode;

    if (el("roverModeChip")) el("roverModeChip").textContent = "MODE " + mode;
    if (el("roverMotionChip")) el("roverMotionChip").textContent = motion;
  }

  function refresh() {
    updateTelemetry();

    const img = document.getElementById("roverStream");
    if (img && (!img.src || img.classList.contains("hidden"))) {
      showVisionStream();
    }
  }

  // ===================== EVENT BUS =====================
  if (window.EventBus) {
    EventBus.on("system:update", () => {
      refresh();
    });

    EventBus.on("nav:page", (page) => {
      if (page === "sentinel") {
        const el = host();
        if (!el) return;
        if (!el.querySelector(".sentinel-grid")) {
          render();
        } else {
          refresh();
          showVisionStream();
        }
      }
    });
  }

  // Initial render if page already active
  if (document.getElementById("page-sentinel")?.classList.contains("active")) {
    render();
  }
})();