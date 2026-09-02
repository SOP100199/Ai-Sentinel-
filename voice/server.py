from flask import Flask, request, send_file, jsonify
import subprocess
import requests
import os
import re
import tempfile

app = Flask(__name__)

# ============================================================
# CONFIGURATION
# ============================================================

OLLAMA_URL = "http://127.0.0.1:11434/api/generate"
OLLAMA_MODEL = "llama3.1:latest"

PIPER_MODEL = os.path.join(
    os.path.dirname(os.path.abspath(__file__)),
    "en_US-lessac-medium.onnx"
)

# ============================================================
# CLEAN LLM RESPONSE
# ============================================================

def clean_response(text):

    # Remove Qwen/Llama thinking sections if present
    text = re.sub(
        r"<think>.*?</think>",
        "",
        text,
        flags=re.DOTALL
    )

    # Remove markdown
    text = re.sub(r"\*\*(.*?)\*\*", r"\1", text)
    text = re.sub(r"\*(.*?)\*", r"\1", text)
    text = re.sub(r"`(.*?)`", r"\1", text)

    return text.strip()


# ============================================================
# ASK OLLAMA
# ============================================================

def ask_ollama(prompt):

    payload = {
        "model": OLLAMA_MODEL,
        "prompt": prompt,
        "stream": False
    }

    print()
    print("[LLM]")
    print("User:", prompt)

    try:

        response = requests.post(
            OLLAMA_URL,
            json=payload,
            timeout=120
        )

        response.raise_for_status()

        data = response.json()

        answer = data.get(
            "response",
            ""
        ).strip()

        answer = clean_response(answer)

        print("AI:", answer)

        return answer

    except Exception as e:

        print("[LLM ERROR]", e)

        return None


# ============================================================
# PIPER TTS
# ============================================================

def generate_tts(text):

    if not os.path.exists(PIPER_MODEL):

        print("[TTS ERROR] Piper model not found:")
        print(PIPER_MODEL)

        return None


    temp_file = tempfile.NamedTemporaryFile(
        suffix=".wav",
        delete=False
    )

    output_file = temp_file.name

    temp_file.close()


    command = [
        "piper",
        "-m",
        PIPER_MODEL,
        "-f",
        output_file
    ]


    print()
    print("[TTS]")
    print("Text:", text)
    print("Model:", PIPER_MODEL)


    try:

        subprocess.run(
            command,
            input=text.encode("utf-8"),
            check=True
        )


        if not os.path.exists(output_file):

            print("[TTS ERROR] WAV was not created")

            return None


        size = os.path.getsize(output_file)

        print("WAV:", output_file)
        print("Size:", size, "bytes")

        return output_file


    except Exception as e:

        print("[TTS ERROR]", e)

        try:
            os.remove(output_file)
        except:
            pass

        return None


# ============================================================
# /tts
#
# ESP32 will use this endpoint.
#
# Example:
#
# http://192.168.0.8:5000/tts?text=Hello
# ============================================================

@app.route("/tts")
def tts():

    text = request.args.get(
        "text",
        ""
    ).strip()


    if not text:

        return jsonify({
            "error": "Missing text"
        }), 400


    wav_file = generate_tts(text)


    if not wav_file:

        return jsonify({
            "error": "TTS generation failed"
        }), 500


    response = send_file(
        wav_file,
        mimetype="audio/wav"
    )


    @response.call_on_close
    def cleanup():

        try:
            os.remove(wav_file)
        except:
            pass


    return response


# ============================================================
# /ask
#
# Text-only LLM endpoint
# ============================================================

@app.route("/ask")
def ask():

    prompt = request.args.get(
        "text",
        ""
    ).strip()


    if not prompt:

        return jsonify({
            "error": "Missing text"
        }), 400


    answer = ask_ollama(prompt)


    if not answer:

        return jsonify({
            "error": "LLM failed"
        }), 500


    return jsonify({
        "response": answer
    })


# ============================================================
# /ask-audio
#
# Ollama → Piper → WAV
# ============================================================

@app.route("/ask-audio")
def ask_audio():

    prompt = request.args.get(
        "text",
        ""
    ).strip()


    if not prompt:

        return jsonify({
            "error": "Missing text"
        }), 400


    # LLM
    answer = ask_ollama(prompt)


    if not answer:

        return jsonify({
            "error": "LLM failed"
        }), 500


    # TTS
    wav_file = generate_tts(answer)


    if not wav_file:

        return jsonify({
            "error": "TTS failed"
        }), 500


    print("[AUDIO] WAV ready")


    response = send_file(
        wav_file,
        mimetype="audio/wav"
    )


    @response.call_on_close
    def cleanup():

        try:
            os.remove(wav_file)
        except:
            pass


    return response


# ============================================================
# STATUS
# ============================================================

@app.route("/status")
def status():

    return jsonify({
        "server": "online",
        "ollama": OLLAMA_MODEL,
        "piper": os.path.basename(PIPER_MODEL),
        "sample_rate": 22050,
        "format": "16-bit mono PCM WAV"
    })


# ============================================================
# START SERVER
# ============================================================

if __name__ == "__main__":

    print()
    print("==========================================")
    print("        AI SENTINEL VOICE SERVER")
    print("==========================================")

    print("Ollama:")
    print(OLLAMA_MODEL)

    print()

    print("Piper:")
    print(PIPER_MODEL)

    print()

    print("Server:")
    print("http://0.0.0.0:5000")

    print()

    print("ESP32 TTS URL:")
    print("http://<LAPTOP-IP>:5000/tts?text=Hello")

    print()

    print("==========================================")
    print()


    app.run(
        host="0.0.0.0",
        port=5000,
        threaded=True
    )