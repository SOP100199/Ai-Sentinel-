from flask import Flask, request, send_file, jsonify
import subprocess
import requests
import os
import re
import tempfile

app = Flask(__name__)

OLLAMA_URL = "http://127.0.0.1:11434/api/generate"
OLLAMA_MODEL = "llama3.1:latest"

BASE_DIR = os.path.dirname(os.path.abspath(__file__))

PIPER_MODEL = os.path.join(BASE_DIR, "en_US-lessac-medium.onnx")


def clean_response(text):
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL)
    text = re.sub(r"\*\*(.*?)\*\*", r"\1", text)
    text = re.sub(r"\*(.*?)\*", r"\1", text)
    return text.strip()


def ask_ollama(prompt):
    payload = {"model": OLLAMA_MODEL, "prompt": prompt, "stream": False}

    print("\n[LLM]")
    print("User:", prompt)

    try:
        response = requests.post(OLLAMA_URL, json=payload, timeout=120)

        response.raise_for_status()

        data = response.json()

        answer = data.get("response", "").strip()
        answer = clean_response(answer)

        print("AI:", answer)

        return answer

    except Exception as e:
        print("[LLM ERROR]", e)
        return None


def generate_piper_wav(text, output_file):
    command = ["piper", "-m", PIPER_MODEL, "-f", output_file]

    subprocess.run(command, input=text.encode("utf-8"), check=True)


def process_voice(input_file, output_file):

    print("[VOICE] Applying Sentinel voice processing...")

    # Deep cinematic AI voice:
    #
    # bass      → stronger low frequencies
    # treble    → slightly reduced harshness
    # asetrate  → lower pitch
    # aresample → restore sample rate
    # compand   → compression for consistent volume
    #
    # This does NOT create a cartoon robot voice.
    # It creates a deeper, heavier AI-assistant character.

    filter_chain = (
        "asetrate=44100*0.88,"
        "aresample=44100,"
        "atempo=1.136,"
        "equalizer=f=120:t=q:w=1:g=4,"
        "equalizer=f=3000:t=q:w=1:g=-2,"
        "acompressor=threshold=-18dB:ratio=3:attack=20:release=120,"
        "volume=1.3"
    )

    command = [
        "ffmpeg",
        "-y",
        "-i",
        input_file,
        "-af",
        filter_chain,
        "-ar",
        "16000",
        "-ac",
        "1",
        "-sample_fmt",
        "s16",
        output_file,
    ]

    subprocess.run(command, check=True)

    print("[VOICE] Processing complete.")

def generate_tts(text):

    piper_file = tempfile.NamedTemporaryFile(
        suffix="_piper.wav",
        delete=False
    )
    piper_file.close()

    final_file = tempfile.NamedTemporaryFile(
        suffix="_sentinel.wav",
        delete=False
    )
    final_file.close()

    try:
        print("[TTS]")
        print("Text:", text)

        # -----------------------------
        # Piper
        # -----------------------------

        piper_command = [
            "piper",
            "-m",
            PIPER_MODEL,
            "-f",
            piper_file.name
        ]

        subprocess.run(
            piper_command,
            input=text.encode("utf-8"),
            check=True
        )

        print("[PIPER] Speech generated.")


        # -----------------------------
        # Simple voice processing
        # -----------------------------
        #
        # Slow down slightly.
        # Do NOT use asetrate.
        # Do NOT use rubberband.
        #

        ffmpeg_command = [
            "ffmpeg",
            "-y",
            "-loglevel",
            "error",

            "-i",
            piper_file.name,

            "-af",
            "atempo=0.90,"
            "equalizer=f=120:t=q:w=1:g=3,"
            "equalizer=f=3000:t=q:w=1:g=-1,"
            "acompressor="
            "threshold=-20dB:"
            "ratio=2:"
            "attack=20:"
            "release=150",

            "-ar",
            "22050",
            "-ac",
            "1",
            "-sample_fmt",
            "s16",

            final_file.name
        ]

        subprocess.run(
            ffmpeg_command,
            check=True
        )

        print("[VOICE] Processing complete.")

        # Remove Piper WAV
        try:
            os.remove(piper_file.name)
        except:
            pass

        return final_file.name

    except Exception as e:

        print("[TTS ERROR]", repr(e))

        try:
            os.remove(piper_file.name)
        except:
            pass

        try:
            os.remove(final_file.name)
        except:
            pass

        return None

@app.route("/tts")
def tts():

    text = request.args.get("text", "").strip()

    if not text:
        return jsonify({"error": "Missing text"}), 400

    wav_file = generate_tts(text)

    if not wav_file:
        return jsonify({"error": "TTS generation failed"}), 500

    response = send_file(wav_file, mimetype="audio/wav")

    @response.call_on_close
    def cleanup():

        try:
            os.remove(wav_file)
        except:
            pass

    return response


@app.route("/ask-audio")
def ask_audio():

    prompt = request.args.get("text", "").strip()

    if not prompt:
        return jsonify({"error": "Missing text"}), 400

    answer = ask_ollama(prompt)

    if not answer:
        return jsonify({"error": "LLM failed"}), 500

    wav_file = generate_tts(answer)

    if not wav_file:
        return jsonify({"error": "TTS failed"}), 500

    response = send_file(wav_file, mimetype="audio/wav")

    @response.call_on_close
    def cleanup():

        try:
            os.remove(wav_file)
        except:
            pass

    return response


@app.route("/ask")
def ask():

    prompt = request.args.get("text", "").strip()

    if not prompt:
        return jsonify({"error": "Missing text"}), 400

    answer = ask_ollama(prompt)

    if not answer:
        return jsonify({"error": "LLM failed"}), 500

    return jsonify({"response": answer})


@app.route("/status")
def status():

    return jsonify(
        {
            "server": "online",
            "ollama": OLLAMA_MODEL,
            "piper": os.path.basename(PIPER_MODEL),
            "voice": "Sentinel Deep",
        }
    )


if __name__ == "__main__":

    print("======================================")
    print(" AI SENTINEL AI SERVER")
    print("======================================")
    print("Ollama:", OLLAMA_MODEL)
    print("Piper :", PIPER_MODEL)
    print("Voice : Sentinel Deep")
    print("Server: http://0.0.0.0:5000")
    print("======================================")

    app.run(host="0.0.0.0", port=5000, threaded=True)
