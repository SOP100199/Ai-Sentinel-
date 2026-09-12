import numpy as np
import whisper
import time
import queue
import torch
import requests
import re
import pyttsx3
import sounddevice as sd

# ================== CONFIG ==================
SAMPLE_RATE = 16000
WAKE_KEYWORDS = [
    "nova", "noba", "nover", "nowa",
    "he knows", "he know", "he knew", "he no",
    "hey nova", "hey no", "hi nova",
    "he's not", "i know he"
]

OLLAMA_URL = "http://127.0.0.1:11434/api/generate"
OLLAMA_MODEL = "llama3.1"
COMMAND_LISTEN_TIME = 6.0
# ============================================

print("Loading Whisper model...")
model = whisper.load_model("base")
print("Model loaded!\n")

tts_engine = pyttsx3.init()
tts_engine.setProperty('rate', 155)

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

def record_audio(seconds=3.8):
    print(f"Recording {seconds} seconds...")
    audio = sd.rec(int(seconds * SAMPLE_RATE), samplerate=SAMPLE_RATE, channels=1, dtype='float32')
    sd.wait()
    audio = audio.flatten()
    
    # Simple volume check
    if np.abs(audio).mean() < 0.01:
        return None
    return audio

def transcribe(audio_np, force_english=True):
    if audio_np is None:
        return ""
    options = {
        "fp16": torch.cuda.is_available(),
        "temperature": 0.0,
    }
    if force_english:
        options["language"] = "en"
    
    result = model.transcribe(audio_np, **options)
    return clean_text(result["text"])

def ask_ollama(prompt):
    try:
        payload = {
            "model": OLLAMA_MODEL,
            "prompt": f"You are Nova, a helpful robot assistant. Keep answers short and natural.\n\nUser: {prompt}",
            "stream": False
        }
        r = requests.post(OLLAMA_URL, json=payload, timeout=45)
        return r.json().get("response", "Okay.").strip()
    except Exception as e:
        print("Ollama error:", e)
        return "Sorry, I'm having trouble right now."

def speak(text):
    print(f"Nova: {text}")
    try:
        tts_engine.say(text)
        tts_engine.runAndWait()
    except Exception as e:
        print("TTS Error:", e)

def main():
    print("=================================")
    print("   Nova - Laptop Mic Test Mode")
    print("=================================")
    print("Say: Hey Nova\n")

    while True:
        try:
            print("Listening for wake word...")
            audio = record_audio(3.8)
            
            if audio is None:
                print("Too quiet, trying again...\n")
                continue

            text = transcribe(audio)
            
            if not text or is_garbage(text):
                print("Heard (ignored):", text)
                continue

            print(f"Heard: {text}")

            if is_wake_word(text):
                print("\n" + "="*42)
                print("   WAKE WORD DETECTED → Nova")
                print("="*42)

                speak("Yes?")
                time.sleep(0.4)

                print(f"Listening for command ({COMMAND_LISTEN_TIME}s)...")
                cmd_audio = record_audio(COMMAND_LISTEN_TIME)
                command = transcribe(cmd_audio)

                if command and not is_garbage(command) and len(command) > 3:
                    print(f"Command: {command}")
                    reply = ask_ollama(command)
                    speak(reply)
                else:
                    print("No clear command detected")
                    speak("Okay, going to sleep.")

                print("\nReady again. Say 'Hey Nova'\n")
            else:
                time.sleep(0.3)

        except KeyboardInterrupt:
            print("\nStopped by user")
            break
        except Exception as e:
            print("Error:", e)
            time.sleep(1)

if __name__ == "__main__":
    main()