import socket
import numpy as np
import whisper
import time
import threading
import queue
import torch
import re
import requests

# ================== CONFIG ==================
HOST = "0.0.0.0"
PORT = 5005
SAMPLE_RATE = 16000
MODEL_SIZE = "base"

# Change this to your ESP32 IP
ESP32_IP = "192.168.0.3"          # ← put your real ESP32 IP here

WAKE_KEYWORDS = ["sentinel", "sentinal", "centinel", "santinel", "sentinell", "sential"]
# ============================================

print("Loading Whisper model...")
model = whisper.load_model(MODEL_SIZE)
print("Model loaded!\n")

audio_queue = queue.Queue(maxsize=50)
is_busy = False

def clean_text(text):
    text = text.lower().strip()
    text = re.sub(r'[^\w\s]', '', text)
    return text

def notify_esp32():
    """Send wake command to ESP32 so it plays sound from its speaker"""
    global is_busy
    try:
        url = f"http://{ESP32_IP}/control?cmd=WAKE"
        print(f"→ Sending WAKE to ESP32...")
        requests.get(url, timeout=2)
        print("→ ESP32 notified")
    except Exception as e:
        print("Failed to notify ESP32:", e)
    finally:
        time.sleep(1.5)
        is_busy = False

def audio_receiver():
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind((HOST, PORT))
    server.listen(1)

    print(f"Waiting for ESP32 on port {PORT}...")
    conn, addr = server.accept()
    print(f"ESP32 connected: {addr}\n")

    buffer = b""
    while True:
        data = conn.recv(4096)
        if not data:
            print("ESP32 disconnected")
            break

        buffer += data
        while len(buffer) >= 32000:
            chunk = buffer[:32000]
            buffer = buffer[32000:]
            if not audio_queue.full():
                audio_queue.put(chunk)

def detect_wakeword():
    global is_busy
    print("Listening for 'Hey Sentinel'...\n")

    while True:
        if is_busy:
            time.sleep(0.1)
            continue

        frames = []
        start = time.time()
        while time.time() - start < 2.8:
            try:
                frames.append(audio_queue.get(timeout=0.4))
            except queue.Empty:
                continue

        if len(frames) < 2:
            continue

        audio_bytes = b"".join(frames)
        audio_np = np.frombuffer(audio_bytes, dtype=np.int16).astype(np.float32) / 32768.0

        volume = np.abs(audio_np).mean()
        if volume < 0.008:
            continue

        result = model.transcribe(
            audio_np,
            language="en",
            fp16=torch.cuda.is_available(),
            temperature=0.0
        )

        text = clean_text(result["text"])
        if text:
            print(f"Heard: {text}")

        if any(word in text for word in WAKE_KEYWORDS):
            print("\n" + "="*45)
            print("   WAKE WORD DETECTED → Hey Sentinel!")
            print("="*45 + "\n")

            is_busy = True
            threading.Thread(target=notify_esp32, daemon=True).start()

if __name__ == "__main__":
    t = threading.Thread(target=audio_receiver, daemon=True)
    t.start()
    detect_wakeword()