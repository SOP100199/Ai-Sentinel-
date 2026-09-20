    const transcriptEl = document.getElementById("transcript");
const debugEl = document.getElementById("debug");
const micBtn = document.getElementById("micBtn");
const hintEl = document.getElementById("hint");

let recognition = null;
let isListening = false;
let finalTranscript = "";

function log(msg) {
  console.log(msg);
  debugEl.textContent = msg;
}

function isMobile() {
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
}

function initSpeech() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    log("SpeechRecognition NOT supported");
    return null;
  }

  const recog = new SpeechRecognition();
  recog.continuous = false;
  recog.interimResults = true;
  recog.lang = "en-US";
  recog.maxAlternatives = 1;

  recog.onstart = () => {
    isListening = true;
    micBtn.classList.add("listening");
    hintEl.textContent = "Listening... speak now";
    log("Speech started");
  };

  recog.onresult = (event) => {
    let interim = "";
    let finalText = "";

    for (let i = event.resultIndex; i < event.results.length; i++) {
      const t = event.results[i][0].transcript;
      if (event.results[i].isFinal) {
        finalText += t + " ";
      } else {
        interim += t;
      }
    }

    if (finalText) finalTranscript += finalText;

    const display = (finalTranscript + interim).trim();
    transcriptEl.textContent = display || "—";
    log(`Result: "${display}"`);
  };

  recog.onerror = (event) => {
    log("Error: " + event.error);
    if (event.error === "not-allowed") {
      hintEl.textContent = "Microphone permission denied";
    }
  };

  recog.onend = () => {
    log("Speech ended");
    // Do not auto-restart in this test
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
  transcriptEl.textContent = "—";

  try {
    recognition.start();
  } catch (e) {
    log("Start failed: " + e.message);
  }
}

function stopListening() {
  if (!isListening) return;

  isListening = false;
  micBtn.classList.remove("listening");
  hintEl.textContent = "Press and hold the button, then speak";

  if (recognition) {
    try { recognition.stop(); } catch (e) {}
  }

  const text = finalTranscript.trim();
  if (text) {
    log("Final text: " + text);
  } else {
    log("No speech captured");
  }
}

// ===== Events =====
if (isMobile()) {
  micBtn.addEventListener("touchstart", (e) => {
    e.preventDefault();
    startListening();
  }, { passive: false });

  micBtn.addEventListener("touchend", (e) => {
    e.preventDefault();
    stopListening();
  });

  micBtn.addEventListener("touchcancel", stopListening);
} else {
  // Desktop fallback
  micBtn.addEventListener("mousedown", startListening);
  micBtn.addEventListener("mouseup", stopListening);
  micBtn.addEventListener("mouseleave", stopListening);
}

log("Page ready. " + (isMobile() ? "Mobile mode" : "Desktop mode"));