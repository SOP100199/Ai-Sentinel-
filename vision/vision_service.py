import os
import time
import threading
import queue
from datetime import datetime, timezone
from pathlib import Path

import cv2
import requests
from dotenv import load_dotenv
from flask import Flask, jsonify, Response
from ultralytics import YOLO

from face_recognition_service import load_owner_faces, recognize_frame

# =========================================================
# LOAD .ENV FROM PROJECT ROOT
# =========================================================
env_path = Path(__file__).resolve().parent.parent / ".env"
print(f"[DEBUG] Loading .env from: {env_path}")
print(f"[DEBUG] .env exists: {env_path.exists()}")

# Force override existing environment variables
load_dotenv(dotenv_path=env_path, override=True)

print(f"[DEBUG] FACE_RECOGNITION_ENABLED = {os.getenv('FACE_RECOGNITION_ENABLED')}")
print(f"[DEBUG] FACE_PROCESS_FPS = {os.getenv('FACE_PROCESS_FPS')}")
# =========================================================
# CONFIG
# =========================================================

VISION_ENABLED = os.getenv("VISION_ENABLED", "1") == "1"
ESP32CAM_STREAM_URL = os.getenv("ESP32CAM_STREAM_URL")

CAMERA_WIDTH = int(os.getenv("VISION_CAMERA_WIDTH", "640"))
CAMERA_HEIGHT = int(os.getenv("VISION_CAMERA_HEIGHT", "480"))

YOLO_CONFIDENCE = float(os.getenv("VISION_CONFIDENCE", "0.45"))
YOLO_FPS = float(os.getenv("VISION_PROCESS_FPS", "12"))
FACE_FPS = float(os.getenv("FACE_PROCESS_FPS", "3"))

PORT = int(os.getenv("VISION_PORT", "5001"))
MODEL_NAME = os.getenv("VISION_MODEL", "yolo11n.pt")

FACE_ENABLED = os.getenv("FACE_RECOGNITION_ENABLED", "1") == "1"
SOURCE = os.getenv("VISION_SOURCE", "esp32cam")

NODE_VISION_EVENT_URL = os.getenv(
    "NODE_VISION_EVENT_URL",
    "http://127.0.0.1:3000/api/vision/event"
)

ALERT_COOLDOWN = int(os.getenv("VISION_ALERT_COOLDOWN", "30"))
JPEG_QUALITY = int(os.getenv("VISION_JPEG_QUALITY", "70"))

# =========================================================
# FLASK
# =========================================================

app = Flask(__name__)

# =========================================================
# STATE
# =========================================================

camera = None
running = False

frame_lock = threading.Lock()
latest_frame = None

ai_lock = threading.Lock()
latest_detections = []
latest_faces = []
security_state = "NONE"

latest_detection = {
    "personCount": 0,
    "detections": [],
    "faces": [],
    "securityState": "NONE",
    "timestamp": None,
    "source": SOURCE,
}

event_queue = queue.Queue(maxsize=10)
last_event_type = None
last_event_time = 0.0

model = None

# =========================================================
# CAMERA
# =========================================================

def open_camera():
    global camera
    print(f"[CAMERA] Connecting to ESP32-CAM → {ESP32CAM_STREAM_URL}")

    if camera is not None:
        try:
            camera.release()
        except:
            pass

    camera = cv2.VideoCapture(ESP32CAM_STREAM_URL, cv2.CAP_FFMPEG)
    camera.set(cv2.CAP_PROP_BUFFERSIZE, 1)
    camera.set(cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, 8000)
    camera.set(cv2.CAP_PROP_READ_TIMEOUT_MSEC, 8000)

    if not camera.isOpened():
        print("[CAMERA] ERROR: Cannot open ESP32-CAM stream")
        return False

    for _ in range(5):
        camera.read()

    print("[CAMERA] ESP32-CAM connected")
    return True


def camera_loop():
    global latest_frame, running
    print("[CAMERA] Capture thread started")

    frame_counter = 0
    fps_start = time.time()
    fail_count = 0

    while running:
        if camera is None or not camera.isOpened():
            print("[CAMERA] Reconnecting in 3 seconds...")
            time.sleep(3)
            open_camera()
            fail_count = 0
            continue

        success, frame = camera.read()

        if not success or frame is None:
            fail_count += 1
            if fail_count >= 8:
                print("[CAMERA] Too many failures → reconnecting")
                try:
                    camera.release()
                except:
                    pass
                time.sleep(2)
                open_camera()
                fail_count = 0
            else:
                time.sleep(0.2)
            continue

        fail_count = 0

        if frame.shape[1] != CAMERA_WIDTH or frame.shape[0] != CAMERA_HEIGHT:
            frame = cv2.resize(frame, (CAMERA_WIDTH, CAMERA_HEIGHT))

        with frame_lock:
            latest_frame = frame

        frame_counter += 1
        if time.time() - fps_start >= 5:
            print(f"[CAMERA] Capture FPS: {frame_counter / 5:.1f}")
            frame_counter = 0
            fps_start = time.time()


def get_frame():
    with frame_lock:
        if latest_frame is None:
            return None
        return latest_frame.copy()


# =========================================================
# YOLO
# =========================================================

def detect_persons(frame):
    if model is None:
        return []

    results = model(
        frame,
        conf=YOLO_CONFIDENCE,
        imgsz=416,
        classes=[0],
        verbose=False,
        device=0,
    )

    detections = []
    for result in results:
        if result.boxes is None:
            continue
        for box in result.boxes:
            conf = float(box.conf[0])
            x1, y1, x2, y2 = map(int, box.xyxy[0].tolist())
            detections.append({
                "class": "person",
                "confidence": round(conf, 3),
                "box": {
                    "x": x1,
                    "y": y1,
                    "width": x2 - x1,
                    "height": y2 - y1,
                }
            })
    return detections


# =========================================================
# FACE WORKER
# =========================================================

def face_worker():
    global latest_faces
    interval = 1.0 / max(FACE_FPS, 0.1)
    print(f"[FACE] Worker started (target {FACE_FPS} FPS)")

    while running:
        start = time.time()

        with ai_lock:
            has_person = len(latest_detections) > 0

        if has_person and FACE_ENABLED:
            frame = get_frame()
            if frame is not None:
                try:
                    faces = recognize_frame(frame)
                    with ai_lock:
                        latest_faces = faces
                except Exception as e:
                    print(f"[FACE] Error: {e}")
        else:
            with ai_lock:
                latest_faces = []

        remaining = interval - (time.time() - start)
        if remaining > 0:
            time.sleep(remaining)


# =========================================================
# SECURITY
# =========================================================

def determine_security_state(person_count, faces):
    if person_count <= 0:
        return "NONE"

    if not faces:
        return "PERSON"

    unknown = sum(1 for f in faces if not f.get("known", False))
    known = sum(1 for f in faces if f.get("known", False))

    if unknown > 0:
        return "INTRUDER"
    if known > 0:
        return "OWNER"
    return "PERSON"


def queue_event(event_type, data):
    event = {
        "event": event_type,
        "source": SOURCE,
        "personCount": data.get("personCount", 0),
        "detections": data.get("detections", []),
        "faces": data.get("faces", []),
        "securityState": data.get("securityState", "NONE"),
        "timestamp": data.get("timestamp"),
    }
    try:
        event_queue.put_nowait(event)
    except queue.Full:
        print("[EVENT] Queue full")


def process_security_state(new_state, data):
    global security_state, last_event_type, last_event_time

    if new_state == security_state:
        return

    print(f"[VISION] Security: {security_state} → {new_state}")
    security_state = new_state

    event_type = None
    if new_state == "INTRUDER":
        event_type = "INTRUDER_DETECTED"
    elif new_state == "OWNER":
        event_type = "OWNER_DETECTED"
    elif new_state == "PERSON":
        event_type = "PERSON_DETECTED"

    if not event_type:
        return

    now = time.time()
    if event_type == last_event_type and (now - last_event_time) < ALERT_COOLDOWN:
        return

    last_event_type = event_type
    last_event_time = now
    queue_event(event_type, data)


# =========================================================
# AI WORKER
# =========================================================

def ai_worker():
    global latest_detections, latest_detection
    interval = 1.0 / max(YOLO_FPS, 0.1)
    print(f"[AI] YOLO worker started (target {YOLO_FPS} FPS)")

    counter = 0
    fps_start = time.time()

    while running:
        start = time.time()
        frame = get_frame()

        if frame is None:
            time.sleep(0.05)
            continue

        try:
            detections = detect_persons(frame)
        except Exception as e:
            print(f"[YOLO] Error: {e}")
            detections = []

        person_count = len(detections)

        with ai_lock:
            faces = list(latest_faces)

        state = determine_security_state(person_count, faces)
        timestamp = datetime.now(timezone.utc).isoformat()

        data = {
            "personCount": person_count,
            "detections": detections,
            "faces": faces,
            "securityState": state,
            "timestamp": timestamp,
            "source": SOURCE,
        }

        with ai_lock:
            latest_detections = detections
            latest_detection = data

        process_security_state(state, data)

        counter += 1
        if time.time() - fps_start >= 5:
            print(f"[AI] Actual YOLO FPS: {counter / 5:.1f}")
            counter = 0
            fps_start = time.time()

        remaining = interval - (time.time() - start)
        if remaining > 0:
            time.sleep(remaining)


# =========================================================
# EVENT SENDER
# =========================================================

def event_sender():
    print("[EVENT] Sender started")
    session = requests.Session()

    while running:
        try:
            event = event_queue.get(timeout=0.5)
        except queue.Empty:
            continue

        try:
            r = session.post(NODE_VISION_EVENT_URL, json=event, timeout=1.5)
            print(f"[EVENT] {event['event']} → HTTP {r.status_code}")
        except Exception as e:
            print(f"[EVENT] Failed: {e}")
        finally:
            event_queue.task_done()


# =========================================================
# DRAW OVERLAY
# =========================================================

def draw_overlay(frame):
    output = frame.copy()

    with ai_lock:
        detections = list(latest_detections)
        faces = list(latest_faces)
        state = security_state

    for det in detections:
        box = det["box"]
        x, y, w, h = box["x"], box["y"], box["width"], box["height"]
        cv2.rectangle(output, (x, y), (x + w, y + h), (0, 255, 0), 2)
        cv2.putText(output, f"PERSON {det['confidence']:.2f}",
                    (x, max(y - 8, 20)),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 255, 0), 2)

    for face in faces:
        box = face["box"]
        x, y, w, h = box["x"], box["y"], box["width"], box["height"]
        known = face.get("known", False)
        color = (0, 255, 0) if known else (0, 0, 255)
        name = face.get("identity", "unknown")
        conf = face.get("confidence", 0)

        label = f"{name} {conf:.2f}" if known else f"UNKNOWN {conf:.2f}"

        cv2.rectangle(output, (x, y), (x + w, y + h), color, 2)
        cv2.putText(output, label, (x, max(y - 8, 20)),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.55, color, 2)

    color = (0, 255, 0) if state in ["OWNER", "NONE"] else (0, 0, 255)
    cv2.putText(output, f"SECURITY: {state}", (15, 30),
                cv2.FONT_HERSHEY_SIMPLEX, 0.75, color, 2)

    cv2.putText(output, "ESP32-CAM", (15, output.shape[0] - 15),
                cv2.FONT_HERSHEY_SIMPLEX, 0.6, (255, 255, 0), 2)

    return output


# =========================================================
# STREAM + API
# =========================================================

def generate_stream():
    while True:
        frame = get_frame()
        if frame is None:
            time.sleep(0.05)
            continue

        output = draw_overlay(frame)
        ok, jpeg = cv2.imencode(".jpg", output, [cv2.IMWRITE_JPEG_QUALITY, JPEG_QUALITY])
        if not ok:
            continue

        data = jpeg.tobytes()
        yield (b"--frame\r\n"
               b"Content-Type: image/jpeg\r\n"
               b"Content-Length: " + str(len(data)).encode() + b"\r\n\r\n" +
               data + b"\r\n")


@app.get("/stream")
def stream():
    return Response(generate_stream(),
                    mimetype="multipart/x-mixed-replace; boundary=frame")


@app.get("/api/detection")
def detection():
    with ai_lock:
        data = dict(latest_detection)
    return jsonify({"success": True, **data})


@app.get("/health")
def health():
    with frame_lock:
        camera_ok = latest_frame is not None
    return jsonify({
        "success": True,
        "service": "vision",
        "source": SOURCE,
        "running": running,
        "cameraAvailable": camera_ok,
        "securityState": security_state,
        "faceEnabled": FACE_ENABLED,
        "yoloTargetFPS": YOLO_FPS,
        "faceTargetFPS": FACE_FPS,
    })


# =========================================================
# MAIN
# =========================================================

def main():
    global model, running

    print("\n==========================================")
    print("   MECHX4 VISION ENGINE — ESP32-CAM")
    print("==========================================\n")

    if not VISION_ENABLED:
        print("[VISION] Disabled")
        app.run(host="127.0.0.1", port=PORT, threaded=True)
        return

    print(f"[VISION] Stream URL : {ESP32CAM_STREAM_URL}")
    print(f"[VISION] YOLO FPS   : {YOLO_FPS}")
    print(f"[VISION] Face FPS   : {FACE_FPS}")
    print(f"[VISION] Face Enabled: {FACE_ENABLED}\n")

    print("[VISION] Loading YOLO...")
    model = YOLO(MODEL_NAME)
    model.to("cuda")
    print(f"[VISION] YOLO running on: {next(model.model.parameters()).device}")

    if FACE_ENABLED:
        print("[FACE] Loading owner faces...")
        try:
            load_owner_faces()
            print("[FACE] Owner faces loaded successfully")
        except Exception as e:
            print(f"[FACE] Failed to load faces: {e}")

    if not open_camera():
        print("[VISION] Failed to open camera")
        return

    running = True

    workers = [
        threading.Thread(target=camera_loop, daemon=True, name="Camera"),
        threading.Thread(target=ai_worker, daemon=True, name="YOLO"),
        threading.Thread(target=event_sender, daemon=True, name="Events"),
    ]

    if FACE_ENABLED:
        workers.append(
            threading.Thread(target=face_worker, daemon=True, name="Face")
        )

    for w in workers:
        w.start()

    print("\n[VISION] All workers started")
    print(f"[VISION] Stream    → http://127.0.0.1:{PORT}/stream")
    print(f"[VISION] Detection → http://127.0.0.1:{PORT}/api/detection")
    print(f"[VISION] Health    → http://127.0.0.1:{PORT}/health\n")

    try:
        app.run(host="127.0.0.1", port=PORT, threaded=True)
    finally:
        running = False
        if camera:
            camera.release()
        print("[VISION] Shutdown complete")


if __name__ == "__main__":
    main()