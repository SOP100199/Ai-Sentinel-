import socket
import numpy as np
import whisper
import time
import threading
import queue
import torch
import requests
import re
import pyttsx3

# ================== CONFIG ==================
ESP32_IP = "192.168.137.26"
AUDIO_PORT = 5005

WAKE_KEYWORDS = [
    "nova", "noba", "nover", "nowa",
    "he knows", "he know", "he knew", "he no",
    "hey nova", "hey no", "hi nova",
    "he's not", "i know he"
]

OLLAMA_URL = "http://127.0.0.1:11434/api/generate"
OLLAMA_MODEL = "llama3.1"

COMMAND_LISTEN_TIME = 6.0      # seconds to wait for command
# ============================================

print("Loading Whisper model...")
model = whisper.load_model("base")
print("Model loaded!\n")

tts_engine = pyttsx3.init()
tts_engine.setProperty('rate', 155)

audio_queue = queue.Queue(maxsize=80)

def clean_text(text):
    text = text.lower().strip()
    text = re.sub(r'[^\w\s]', '', text)
    return text

def is_wake_word(text):
    if not text:
        return False
    text = text.lower()
    for word in WAKE_KEYWORDS:
        if word in text:
            return True
    if "he" in text and ("no" in text or "know" in text or "knew" in text):
        return True
    return False

def is_garbage(text):
    if not text or len(text) < 4:
        return True
    words = text.split()
    if len(words) > 6 and len(set(words)) / len(words) < 0.4:
        return True
    return False

def clear_queue():
    while not audio_queue.empty():
        try:
            audio_queue.get_nowait()
        except:
            break

def audio_receiver():
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind(("0.0.0.0", AUDIO_PORT))
    server.listen(1)
    print(f"Waiting for ESP32 on port {AUDIO_PORT}...")
    conn, addr = server.accept()
    print(f"ESP32 connected from {addr}\n")

    buffer = b""
    while True:
        try:
            data = conn.recv(4096)
            if not data:
                break
            buffer += data
            while len(buffer) >= 32000:
                chunk = buffer[:32000]
                buffer = buffer[32000:]
                if not audio_queue.full():
                    audio_queue.put(chunk)
        except:
            break

def record_audio(seconds=3.8):
    frames = []
    start = time.time()
    while time.time() - start < seconds:
        try:
            frames.append(audio_queue.get(timeout=0.4))
        except queue.Empty:
            continue
    if len(frames) < 3:
        return None
    audio_np = np.frombuffer(b"".join(frames), dtype=np.int16).astype(np.float32) / 32768.0
    if np.abs(audio_np).mean() < 0.011:
        return None
    return audio_np

def transcribe(audio_np, force_english=True):
    if audio_np is None:
        return ""
    options = {"fp16": torch.cuda.is_available(), "temperature": 0.0}
    if force_english:
        options["language"] = "en"
    result = model.transcribe(audio_np, **options)
    return clean_text(result["text"])

def ask_ollama(prompt):
    try:
        payload = {
            "model": OLLAMA_MODEL,
            "prompt": f"You are Nova, a helpful and friendly robot assistant. Keep your answers short and natural.\n\nUser: {prompt}",
            "stream": False
        }
        r = requests.post(OLLAMA_URL, json=payload, timeout=45)
        return r.json().get("response", "Okay.").strip()
    except Exception as e:
        print("Ollama error:", e)
        return "Sorry, I'm having some trouble right now."

def speak(text):
    print(f"Nova: {text}")
    try:
        tts_engine.say(text)
        tts_engine.runAndWait()
    except Exception as e:
        print("TTS Error:", e)

def main():
    t = threading.Thread(target=audio_receiver, daemon=True)
    t.start()

    print("System Ready — Say 'Hey Nova'\n")

    while True:
        try:
            clear_queue()
            print("Listening for wake word...")

            audio = record_audio(3.8)
            if audio is None:
                continue

            text = transcribe(audio)
            if not text or is_garbage(text):
                continue

            print(f"Heard: {text}")

            if is_wake_word(text):
                print("\n" + "="*42)
                print("   WAKE WORD DETECTED → Nova")
                print("="*42)

                speak("Yes?")
                time.sleep(0.5)
                clear_queue()

                # ========== Listen for command ==========
                print(f"Listening for command ({COMMAND_LISTEN_TIME} sec)...")
                cmd_audio = record_audio(COMMAND_LISTEN_TIME)
                command = transcribe(cmd_audio)

                if command and not is_garbage(command) and len(command) > 3:
                    print(f"Command: {command}")
                    reply = ask_ollama(command)
                    speak(reply)
                else:
                    # No clear speech → Sleep mode
                    print("No command detected → Going to Sleep Mode")
                    speak("Okay, going to sleep.")
                
                print("\nBack to sleep. Say 'Hey Nova' to wake me.\n")

        except Exception as e:
            print("Error:", e)
            time.sleep(1)

if __name__ == "__main__":
    main()