import os
import sys
import wave
import struct
import socket
import subprocess
import tempfile
import shutil
import time

# ============================================================
# AI SENTINEL — PIPER TTS → ESP32 UDP AUDIO BRIDGE
# ============================================================

ESP32_PORT = int(os.getenv("ESP32_AUDIO_PORT", "4444"))

# Audio format sent to ESP32
TARGET_RATE = 16000
CHUNK_SAMPLES = 240          # 15 ms @ 16 kHz
SAMPLE_WIDTH = 2             # 16-bit PCM


# Default Piper voice
DEFAULT_VOICE = os.getenv(
    "PIPER_VOICE",
    "en_US-lessac-medium"
)


# ============================================================
# UTILITY
# ============================================================

def find_piper():
    """
    Find the Piper executable.

    On Windows, 'piper' may resolve to piper.exe.
    """

    piper = shutil.which("piper")

    if piper:
        return piper

    piper = shutil.which("piper.exe")

    if piper:
        return piper

    # Fallback: run Piper as a Python module
    return None


# ============================================================
# PIPER TTS
# ============================================================

def make_wav(text, voice=None):
    """
    Convert text to WAV using Piper.

    Piper 1.7.0 uses the voice name rather than
    directly passing the .onnx file path.
    """

    if not text or not text.strip():
        raise ValueError("TTS text is empty")

    voice = voice or DEFAULT_VOICE

    fd, wav_path = tempfile.mkstemp(
        suffix=".wav",
        prefix="sentinel_tts_"
    )

    os.close(fd)

    print()
    print("[TTS] Piper")
    print(f"[TTS] Voice : {voice}")
    print(f"[TTS] Text  : {text}")

    piper_exe = find_piper()

    if piper_exe:

        command = [
            piper_exe,
            "-m",
            voice,
            "-f",
            wav_path
        ]

    else:

        command = [
            sys.executable,
            "-m",
            "piper",
            "-m",
            voice,
            "-f",
            wav_path
        ]

    try:

        result = subprocess.run(
            command,
            input=text,
            text=True,
            capture_output=True,
            encoding="utf-8",
            errors="replace"
        )

        if result.returncode != 0:

            print("[TTS] Piper error:")
            print(result.stderr)

            raise RuntimeError(
                "Piper TTS failed"
            )

        if not os.path.exists(wav_path):

            raise RuntimeError(
                "Piper did not create WAV file"
            )

        size = os.path.getsize(wav_path)

        if size < 44:

            raise RuntimeError(
                "Generated WAV file is invalid"
            )

        print(f"[TTS] WAV created: {wav_path}")
        print(f"[TTS] WAV size   : {size} bytes")

        return wav_path

    except Exception:

        if os.path.exists(wav_path):
            try:
                os.remove(wav_path)
            except Exception:
                pass

        raise


# ============================================================
# AUDIO RESAMPLER
# ============================================================

def resample_linear(samples, source_rate, target_rate):
    """
    Simple linear PCM resampler.

    Input:
        list[int]

    Output:
        list[int]
    """

    if not samples:
        return []

    if source_rate == target_rate:
        return samples

    output_length = int(
        len(samples) * target_rate / source_rate
    )

    output = []

    ratio = source_rate / target_rate

    for i in range(output_length):

        position = i * ratio

        index = int(position)

        fraction = position - index

        if index >= len(samples) - 1:

            value = samples[-1]

        else:

            a = samples[index]
            b = samples[index + 1]

            value = int(
                a + (b - a) * fraction
            )

        # Clamp to signed 16-bit
        if value > 32767:
            value = 32767

        elif value < -32768:
            value = -32768

        output.append(value)

    return output


# ============================================================
# WAV → MONO 16-BIT 16kHz PCM
# ============================================================

def wav_to_pcm(wav_path):
    """
    Read Piper WAV and convert it to:

        MONO
        16-bit signed PCM
        16000 Hz
    """

    print()
    print("[AUDIO] Reading WAV...")

    with wave.open(wav_path, "rb") as wav:

        channels = wav.getnchannels()
        rate = wav.getframerate()
        width = wav.getsampwidth()
        frames = wav.getnframes()

        raw = wav.readframes(frames)

    print(f"[AUDIO] Channels : {channels}")
    print(f"[AUDIO] Rate     : {rate} Hz")
    print(f"[AUDIO] Width    : {width * 8}-bit")
    print(f"[AUDIO] Frames   : {frames}")

    if width != 2:

        raise RuntimeError(
            f"Unsupported sample width: {width} bytes"
        )

    if not raw:

        raise RuntimeError(
            "WAV contains no audio data"
        )

    # Convert raw bytes → signed 16-bit samples
    sample_count = len(raw) // 2

    samples = list(
        struct.unpack(
            "<" + ("h" * sample_count),
            raw
        )
    )

    # --------------------------------------------------------
    # Convert stereo/multichannel → mono
    # --------------------------------------------------------

    if channels > 1:

        mono = []

        for i in range(
            0,
            len(samples),
            channels
        ):

            total = 0
            count = 0

            for c in range(channels):

                index = i + c

                if index < len(samples):

                    total += samples[index]
                    count += 1

            if count:

                value = int(total / count)

                mono.append(value)

        samples = mono

    # --------------------------------------------------------
    # Resample
    # --------------------------------------------------------

    if rate != TARGET_RATE:

        print(
            f"[AUDIO] Resampling {rate} Hz → "
            f"{TARGET_RATE} Hz"
        )

        samples = resample_linear(
            samples,
            rate,
            TARGET_RATE
        )

    pcm = struct.pack(
        "<" + ("h" * len(samples)),
        *samples
    )

    duration = len(samples) / TARGET_RATE

    print(
        f"[AUDIO] PCM size : {len(pcm)} bytes"
    )

    print(
        f"[AUDIO] Duration : {duration:.2f} seconds"
    )

    return pcm


# ============================================================
# UDP AUDIO TRANSMISSION
# ============================================================

def send_audio(pcm, host):
    """
    Send PCM audio to ESP32.

    Packet format:

        4 bytes  = sequence number, BIG endian
        N bytes  = signed 16-bit PCM

    ESP32 must listen on UDP port 4444.
    """

    if not pcm:

        raise RuntimeError(
            "No PCM audio to send"
        )

    print()
    print("[UDP] Sending audio")
    print(f"[UDP] ESP32 : {host}")
    print(f"[UDP] Port  : {ESP32_PORT}")
    print(
        f"[UDP] Audio : {len(pcm)} bytes"
    )

    sock = socket.socket(
        socket.AF_INET,
        socket.SOCK_DGRAM
    )

    # Small timeout so a broken network doesn't
    # hang the process forever.
    sock.settimeout(2.0)

    sequence = 0

    packet_size = CHUNK_SAMPLES * SAMPLE_WIDTH

    packets = (
        len(pcm) + packet_size - 1
    ) // packet_size

    print(
        f"[UDP] Packets: {packets}"
    )

    try:

        for position in range(
            0,
            len(pcm),
            packet_size
        ):

            payload = pcm[
                position:
                position + packet_size
            ]

            # 4-byte BIG-ENDIAN sequence number
            header = struct.pack(
                ">I",
                sequence
            )

            packet = header + payload

            sock.sendto(
                packet,
                (host, ESP32_PORT)
            )

            sequence += 1

            # Audio packet duration:
            #
            # 240 samples / 16000 =
            # 0.015 seconds
            #
            # This prevents flooding the ESP32.
            time.sleep(
                len(payload)
                / SAMPLE_WIDTH
                / TARGET_RATE
            )

        print(
            f"[UDP] Finished. "
            f"{sequence} packets sent."
        )

    except OSError as e:

        raise RuntimeError(
            f"UDP send failed: {e}"
        )

    finally:

        sock.close()


# ============================================================
# COMPLETE TTS PIPELINE
# ============================================================

def speak(text, esp32_host, voice=None):
    """
    Complete pipeline:

        TEXT
         ↓
        Piper
         ↓
        WAV
         ↓
        MONO 16-bit 16kHz PCM
         ↓
        UDP
         ↓
        ESP32
    """

    wav_path = None

    try:

        # ----------------------------------------------------
        # 1. Piper
        # ----------------------------------------------------

        wav_path = make_wav(
            text,
            voice
        )

        # ----------------------------------------------------
        # 2. WAV → PCM
        # ----------------------------------------------------

        pcm = wav_to_pcm(
            wav_path
        )

        # ----------------------------------------------------
        # 3. UDP → ESP32
        # ----------------------------------------------------

        send_audio(
            pcm,
            esp32_host
        )

        print()
        print("[SUCCESS] TTS audio sent to ESP32.")

    finally:

        # Always delete temporary WAV
        if wav_path and os.path.exists(wav_path):

            try:

                os.remove(wav_path)

                print(
                    "[CLEANUP] Temporary WAV deleted."
                )

            except Exception:
                pass


# ============================================================
# COMMAND LINE
# ============================================================

def print_usage():
    print()
    print(
        "Usage:"
    )
    print(
        'python voice\\tts_bridge.py '
        '"Hello Sentinel" ESP32_IP'
    )
    print()
    print(
        "Example:"
    )
    print(
        'python voice\\tts_bridge.py '
        '"Hello, this is AI Sentinel" '
        '10.67.169.209'
    )
    print()
    print(
        "Optional voice:"
    )
    print(
        'python voice\\tts_bridge.py '
        '"Hello Sentinel" '
        '10.67.169.209 '
        'en_US-lessac-medium'
    )
    print()


# ============================================================
# MAIN
# ============================================================

def main():

    print()
    print("======================================")
    print(" AI SENTINEL — PIPER TTS BRIDGE")
    print("======================================")

    # --------------------------------------------------------
    # Arguments
    # --------------------------------------------------------

    if len(sys.argv) < 3:

        print_usage()
        sys.exit(1)

    text = sys.argv[1]
    esp32_host = sys.argv[2]

    voice = (
        sys.argv[3]
        if len(sys.argv) >= 4
        else DEFAULT_VOICE
    )

    # --------------------------------------------------------
    # Header
    # --------------------------------------------------------

    print(
        f"ESP32: {esp32_host}"
    )

    print(
        f"Port : {ESP32_PORT}"
    )

    print(
        f"Voice: {voice}"
    )

    print(
        f"Rate : {TARGET_RATE} Hz"
    )

    print()

    # --------------------------------------------------------
    # Run
    # --------------------------------------------------------

    try:

        speak(
            text,
            esp32_host,
            voice
        )

    except KeyboardInterrupt:

        print()
        print(
            "[STOP] Interrupted by user."
        )

        sys.exit(1)

    except Exception as e:

        print()
        print(
            "[ERROR]",
            str(e)
        )

        sys.exit(1)


# ============================================================
# ENTRY POINT
# ============================================================

if __name__ == "__main__":
    main()