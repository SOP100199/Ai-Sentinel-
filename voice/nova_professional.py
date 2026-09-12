import numpy as np
import whisper
import torch
import pyttsx3
import sounddevice as sd
import queue
import threading
import time
import requests
import re

# ================== CONFIG ==================
SAMPLE_RATE = 16000
BLOCK_SIZE = 800               # 50ms blocks
SILENCE_THRESHOLD = 0.015      # Adjust if needed (higher = less sensitive)
SILENCE_DURATION = 1.3         # Seconds of silence to stop listening
MAX_UTTERANCE = 8.0            # Max seconds for one sentence
CONVERSATION_TIMEOUT = 11.0    # Silence before going back to sleep

WAKE_KEYWORDS = [
    "nova", "noba", "hey nova", "hi nova",
    "he knew", "he know", "he no", "he knows"
]

OLLAMA_URL = "http://127.0.0.1:11434/api/generate"
OLLAMA_MODEL = "llama3.1"
# ============================================

print("Loading Whisper model...")
model = whisper.load_model("base")
print("Model loaded!\n")

tts = pyttsx3.init()
tts.setProperty('rate', 155)

audio_q = queue.Queue()

def clean_text(text):
    return re.sub(r'[^\w\s]', '', text.lower().strip())

def is_wake_word(text):
    text = text.lower()
    return any(k in text for k in WAKE_KEYWORDS)

def ask_ollama(prompt):
    try:
        payload = {
            "model": OLLAMA_MODEL,
            "prompt": f"You are Nova, a helpful and friendly AI assistant. Keep answers short and natural.\n\nUser: {prompt}",
            "stream": False
        }
        r = requests.post(OLLAMA_URL, json=payload, timeout=40)
        return r.json().get("response", "Okay.").strip()
    except Exception as e:
        print("Ollama error:", e)
        return "Sorry, I'm having trouble right now."

def speak(text):
    print(f"Nova: {text}")
    try:
        tts.say(text)
        tts.runAndWait()
    except Exception as e:
        print("TTS error:", e)

def audio_callback(indata, frames, time_info, status):
    audio_q.put(indata.copy())

def get_volume(audio_chunk):
    return np.abs(audio_chunk).mean()

def record_utterance():
    """Record until the user stops speaking"""
    frames = []
    speaking = False
    silence_start = None
    start_time = time.time()

    while time.time() - start_time < MAX_UTTERANCE:
        try:
            chunk = audio_q.get(timeout=0.4)
        except queue.Empty:
            continue

        volume = get_volume(chunk)

        if not speaking:
            if volume > SILENCE_THRESHOLD:
                speaking = True
                frames.append(chunk)
                silence_start = None
        else:
            frames.append(chunk)
            if volume < SILENCE_THRESHOLD:
                if silence_start is None:
                    silence_start = time.time()
                elif time.time() - silence_start > SILENCE_DURATION:
                    break
            else:
                silence_start = None

    if not frames:
        return None

    audio = np.concatenate(frames, axis=0).flatten()
    return audio.astype(np.float32)

def transcribe(audio_np):
    if audio_np is None or len(audio_np) < SAMPLE_RATE * 0.35:
        return ""
    result = model.transcribe(
        audio_np,
        language="en",
        fp16=torch.cuda.is_available(),
        temperature=0.0
    )
    return clean_text(result["text"])

def main():
    print("======================================")
    print("     Nova - Professional Voice Mode")
    print("======================================")
    print("Say 'Hey Nova' to start\n")

    with sd.InputStream(samplerate=SAMPLE_RATE, channels=1,
                        dtype='float32', blocksize=BLOCK_SIZE,
                        callback=audio_callback):

        conversation_mode = False
        last_active = time.time()

        while True:
            try:
                if not conversation_mode:
                    print("Sleeping... (Say Hey Nova)")
                    audio = record_utterance()
                    text = transcribe(audio)

                    if text:
                        print(f"Heard: {text}")

                    if is_wake_word(text):
                        print("\n→ Nova Activated")
                        speak("Yes?")
                        conversation_mode = True
                        last_active = time.time()

                else:
                    # Active conversation
                    audio = record_utterance()
                    text = transcribe(audio)

                    if text:
                        print(f"You: {text}")
                        last_active = time.time()
                        reply = ask_ollama(text)
                        speak(reply)
                    else:
                        if time.time() - last_active > CONVERSATION_TIMEOUT:
                            print("→ Going to sleep")
                            speak("Okay, going to sleep.")
                            conversation_mode = False

            except KeyboardInterrupt:
                print("\nStopped by user")
                break
            except Exception as e:
                print("Error:", e)
                time.sleep(0.5)

if __name__ == "__main__":
    main()