import os
import time
import threading
from datetime import datetime, timezone

import cv2
import requests

from flask import Flask, jsonify, Response

from ultralytics import YOLO

from face_recognition_service import load_owner_faces, recognize_frame

# =========================================================
# CONFIG
# =========================================================

NODE_EVENT_URL = os.getenv(
    "NODE_VISION_EVENT_URL", "http://127.0.0.1:3000/api/vision/event"
)

CAMERA_INDEX = int(os.getenv("LAPTOP_CAMERA_INDEX", "3"))

WIDTH = int(os.getenv("VISION_CAMERA_WIDTH", "640"))

HEIGHT = int(os.getenv("VISION_CAMERA_HEIGHT", "480"))

CONFIDENCE = float(os.getenv("VISION_CONFIDENCE", "0.45"))

PROCESS_FPS = float(os.getenv("VISION_PROCESS_FPS", "12"))

JPEG_QUALITY = int(os.getenv("VISION_JPEG_QUALITY", "70"))

PORT = int(os.getenv("VISION_PORT", "5001"))

MODEL_NAME = os.getenv("VISION_MODEL", "yolo11n.pt")


# =========================================================
# FLASK
# =========================================================

app = Flask(__name__)


# =========================================================
# MODEL
# =========================================================

print(f"[VISION] Loading YOLO: {MODEL_NAME}")

model = YOLO(MODEL_NAME)


# =========================================================
# CAMERA
# =========================================================

camera = None


def open_camera():

    global camera

    if camera is not None:

        camera.release()

    if os.name == "nt":

        camera = cv2.VideoCapture(CAMERA_INDEX, cv2.CAP_DSHOW)

    else:

        camera = cv2.VideoCapture(CAMERA_INDEX)

    camera.set(cv2.CAP_PROP_FRAME_WIDTH, WIDTH)

    camera.set(cv2.CAP_PROP_FRAME_HEIGHT, HEIGHT)

    camera.set(cv2.CAP_PROP_BUFFERSIZE, 1)

    if not camera.isOpened():

        print(f"[VISION] Cannot open camera " f"{CAMERA_INDEX}")

        return False

    print(f"[VISION] Camera opened: " f"{CAMERA_INDEX}")

    return True


# =========================================================
# STATE
# =========================================================

frame_lock = threading.Lock()

latest_frame = None

latest_detection = {
    "personCount": 0,
    "detections": [],
    "security": "CLEAR",
    "timestamp": None,
}


last_event_key = None


# =========================================================
# PERSON DETECTION
# =========================================================


def detect_people(frame):

    results = model.predict(frame, conf=CONFIDENCE, classes=[0], verbose=False)

    people = []

    for result in results:

        if result.boxes is None:

            continue

        for box in result.boxes:

            confidence = float(box.conf[0])

            x1, y1, x2, y2 = map(int, box.xyxy[0].tolist())

            people.append(
                {
                    "class": "person",
                    "confidence": round(confidence, 3),
                    "box": {"x": x1, "y": y1, "width": x2 - x1, "height": y2 - y1},
                    "identity": "unknown",
                    "known": False,
                    "authorized": False,
                    "faceDetected": False,
                    "faceConfidence": 0.0,
                }
            )

    return people


# =========================================================
# FACE -> PERSON ASSOCIATION
# =========================================================


def inside(px, py, box):

    return (
        px >= box["x"]
        and px <= box["x"] + box["width"]
        and py >= box["y"]
        and py <= box["y"] + box["height"]
    )


def attach_faces(people, faces):

    for face in faces:

        box = face.get("box")

        if not box:

            continue

        cx = box["x"] + box["width"] / 2

        cy = box["y"] + box["height"] / 2

        best = None

        for person in people:

            if inside(cx, cy, person["box"]):

                best = person

                break

        if best is None:

            continue

        best["faceDetected"] = True

        best["identity"] = face.get("identity", "unknown")

        best["known"] = bool(face.get("known", False))

        best["authorized"] = best["known"]

        best["faceConfidence"] = face.get("confidence", 0.0)


# =========================================================
# SECURITY CLASSIFICATION
# =========================================================


def classify(people):

    if not people:

        return "CLEAR"

    for person in people:

        if not person["authorized"]:

            return "INTRUDER"

    return "AUTHORIZED"


# =========================================================
# SEND NODE EVENT
# =========================================================


def send_event(security, people):

    global last_event_key

    identities = tuple((p.get("identity"), bool(p.get("authorized"))) for p in people)

    key = (security, identities)

    if key == last_event_key:

        return

    last_event_key = key

    payload = {
        "event": "PERSON_DETECTED" if people else "PERSON_CLEARED",
        "source": "laptop",
        "personCount": len(people),
        "detections": people,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }

    try:

        response = requests.post(NODE_EVENT_URL, json=payload, timeout=2)

        print("[VISION] Event:", security, response.status_code)

    except Exception as error:

        print("[VISION] Node event error:", error)


# =========================================================
# WORKER
# =========================================================


def vision_worker():

    global latest_frame
    global latest_detection

    if not open_camera():

        return

    interval = 1.0 / max(PROCESS_FPS, 1)

    while True:

        started = time.time()

        ok, frame = camera.read()

        if not ok:

            open_camera()

            time.sleep(0.2)

            continue

        people = detect_people(frame)

        # ---------------------------------------------
        # Face recognition
        # ---------------------------------------------

        try:

            faces = recognize_frame(frame)

            attach_faces(people, faces)

        except Exception as error:

            print("[FACE] Error:", error)

        security = classify(people)

        # ---------------------------------------------
        # Draw
        # ---------------------------------------------

        for person in people:

            box = person["box"]

            x = box["x"]

            y = box["y"]

            w = box["width"]

            h = box["height"]

            if person["authorized"]:

                label = f'{person["identity"]} ' f"| AUTHORIZED"

            elif person["faceDetected"]:

                label = "UNKNOWN | ALERT"

            else:

                label = "PERSON | VERIFY"

            cv2.rectangle(frame, (x, y), (x + w, y + h), (255, 255, 255), 2)

            cv2.putText(
                frame,
                label,
                (x, max(y - 10, 20)),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.5,
                (255, 255, 255),
                2,
            )

        # ---------------------------------------------
        # Status
        # ---------------------------------------------

        cv2.putText(
            frame,
            f"AI SENTINEL | PERSONS: {len(people)}",
            (10, 25),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.65,
            (255, 255, 255),
            2,
        )

        cv2.putText(
            frame,
            f"SECURITY: {security}",
            (10, 55),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.6,
            (255, 255, 255),
            2,
        )

        # ---------------------------------------------
        # State
        # ---------------------------------------------

        with frame_lock:

            latest_detection = {
                "personCount": len(people),
                "detections": people,
                "security": security,
                "timestamp": datetime.now(timezone.utc).isoformat(),
            }

            ok, encoded = cv2.imencode(
                ".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, JPEG_QUALITY]
            )

            if ok:

                latest_frame = encoded.tobytes()

        # ---------------------------------------------
        # Notify Node
        # ---------------------------------------------

        send_event(security, people)

        elapsed = time.time() - started

        delay = interval - elapsed

        if delay > 0:

            time.sleep(delay)


# =========================================================
# API
# =========================================================


@app.get("/")
def root():

    return jsonify(
        {
            "service": "AI Sentinel Vision",
            "online": True,
            "stream": "/stream",
            "status": "/status",
        }
    )


@app.get("/status")
def status():

    with frame_lock:

        return jsonify(latest_detection)


@app.get("/stream")
def stream():

    def generate():

        while True:

            with frame_lock:

                frame = latest_frame

            if frame:

                yield (
                    b"--frame\r\n"
                    b"Content-Type: "
                    b"image/jpeg\r\n\r\n" + frame + b"\r\n"
                )

            time.sleep(0.03)

    return Response(generate(), mimetype="multipart/x-mixed-replace; " "boundary=frame")


# =========================================================
# START
# =========================================================

if __name__ == "__main__":

    print("[FACE] Loading face database...")

    load_owner_faces()

    threading.Thread(target=vision_worker, daemon=True).start()

    print(f"[VISION] http://127.0.0.1:{PORT}")

    app.run(host="0.0.0.0", port=PORT, threaded=True, debug=False)
