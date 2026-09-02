import os
import time
import threading
import queue
from datetime import datetime, timezone

import cv2
import requests

from dotenv import load_dotenv
from flask import Flask, jsonify, Response
from ultralytics import YOLO

from face_recognition_service import (
    load_owner_faces,
    recognize_frame,
)

load_dotenv()


# =========================================================
# CONFIG
# =========================================================

VISION_ENABLED = os.getenv(
    "VISION_ENABLED", "1"
) == "1"

CAMERA_INDEX = int(
    os.getenv("LAPTOP_CAMERA_INDEX", "0")
)

CAMERA_WIDTH = int(
    os.getenv("VISION_CAMERA_WIDTH", "640")
)

CAMERA_HEIGHT = int(
    os.getenv("VISION_CAMERA_HEIGHT", "480")
)

YOLO_CONFIDENCE = float(
    os.getenv("VISION_CONFIDENCE", "0.50")
)

YOLO_FPS = float(
    os.getenv("VISION_PROCESS_FPS", "8")
)

FACE_FPS = float(
    os.getenv("FACE_PROCESS_FPS", "3")
)

PORT = int(
    os.getenv("VISION_PORT", "5001")
)

MODEL_NAME = os.getenv(
    "VISION_MODEL",
    "yolo11n.pt"
)

FACE_ENABLED = os.getenv(
    "FACE_RECOGNITION_ENABLED",
    "1"
) == "1"

SOURCE = os.getenv(
    "VISION_SOURCE",
    "laptop"
)

NODE_VISION_EVENT_URL = os.getenv(
    "NODE_VISION_EVENT_URL",
    "http://127.0.0.1:3000/api/vision/event"
)

ALERT_COOLDOWN = int(
    os.getenv(
        "VISION_ALERT_COOLDOWN",
        "30"
    )
)

JPEG_QUALITY = int(
    os.getenv(
        "VISION_JPEG_QUALITY",
        "70"
    )
)


# =========================================================
# FLASK
# =========================================================

app = Flask(__name__)


# =========================================================
# CAMERA STATE
# =========================================================

camera = None

running = False

frame_lock = threading.Lock()

latest_frame = None

latest_frame_time = 0.0


# =========================================================
# AI STATE
# =========================================================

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


# =========================================================
# EVENT QUEUE
# =========================================================

event_queue = queue.Queue(
    maxsize=10
)


last_event_type = None
last_event_time = 0.0


# =========================================================
# YOLO
# =========================================================

model = None


# =========================================================
# CAMERA
# =========================================================

def open_camera():

    global camera

    print(
        f"[CAMERA] Opening camera "
        f"index={CAMERA_INDEX}"
    )

    camera = cv2.VideoCapture(
        CAMERA_INDEX,
        cv2.CAP_DSHOW
    )

    if not camera.isOpened():

        print(
            f"[CAMERA] ERROR: "
            f"Cannot open camera {CAMERA_INDEX}"
        )

        return False

    camera.set(
        cv2.CAP_PROP_FRAME_WIDTH,
        CAMERA_WIDTH
    )

    camera.set(
        cv2.CAP_PROP_FRAME_HEIGHT,
        CAMERA_HEIGHT
    )

    camera.set(
        cv2.CAP_PROP_BUFFERSIZE,
        1
    )

    # Some webcams support MJPG and perform
    # significantly better with it.
    camera.set(
        cv2.CAP_PROP_FOURCC,
        cv2.VideoWriter_fourcc(
            *"MJPG"
        )
    )

    actual_width = int(
        camera.get(
            cv2.CAP_PROP_FRAME_WIDTH
        )
    )

    actual_height = int(
        camera.get(
            cv2.CAP_PROP_FRAME_HEIGHT
        )
    )

    actual_fps = camera.get(
        cv2.CAP_PROP_FPS
    )

    print(
        f"[CAMERA] Opened successfully"
    )

    print(
        f"[CAMERA] Resolution: "
        f"{actual_width}x{actual_height}"
    )

    print(
        f"[CAMERA] Driver FPS: "
        f"{actual_fps:.1f}"
    )

    return True


# =========================================================
# CAMERA CAPTURE
# =========================================================

def camera_loop():

    global latest_frame
    global latest_frame_time
    global running

    print(
        "[CAMERA] Capture thread started"
    )

    frame_counter = 0

    fps_start = time.time()

    while running:

        if camera is None:

            time.sleep(0.05)

            continue

        success, frame = camera.read()

        if not success:

            print(
                "[CAMERA] Frame read failed"
            )

            time.sleep(0.1)

            continue

        # -------------------------------------------------
        # IMPORTANT
        #
        # Only keep ONE frame.
        #
        # Never build a queue of old frames.
        # -------------------------------------------------

        with frame_lock:

            latest_frame = frame

            latest_frame_time = time.time()

        frame_counter += 1

        # Print camera FPS every 5 seconds.

        elapsed = (
            time.time() - fps_start
        )

        if elapsed >= 5:

            fps = (
                frame_counter /
                elapsed
            )

            print(
                f"[CAMERA] Capture FPS: "
                f"{fps:.1f}"
            )

            frame_counter = 0
            fps_start = time.time()


# =========================================================
# LATEST FRAME
# =========================================================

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
    )

    detections = []

    for result in results:

        if result.boxes is None:
            continue

        for box in result.boxes:

            confidence = float(box.conf[0])

            x1, y1, x2, y2 = map(
                int,
                box.xyxy[0].tolist()
            )

            detections.append({
                "class": "person",
                "confidence": round(
                    confidence,
                    3
                ),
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
    global running

    interval = (
        1.0 /
        max(FACE_FPS, 0.1)
    )

    print(
        f"[FACE] Worker started "
        f"target={FACE_FPS} FPS"
    )

    while running:

        started = time.time()

        frame = get_frame()

        if frame is not None:

            try:

                faces = recognize_frame(
                    frame
                )

                with ai_lock:

                    latest_faces = faces

            except Exception as exc:

                print(
                    f"[FACE] ERROR: "
                    f"{exc}"
                )

        elapsed = (
            time.time() - started
        )

        remaining = (
            interval - elapsed
        )

        if remaining > 0:

            time.sleep(
                remaining
            )


# =========================================================
# SECURITY STATE
# =========================================================

def determine_security_state(
    person_count,
    faces
):

    if person_count <= 0:

        return "NONE"

    if not faces:

        return "PERSON"

    unknown = sum(
        1
        for face in faces
        if not face.get("known", False)
    )

    known = sum(
        1
        for face in faces
        if face.get("known", False)
    )

    if unknown > 0:

        return "INTRUDER"

    if known > 0:

        return "OWNER"

    return "PERSON"


# =========================================================
# EVENT
# =========================================================

def queue_event(
    event_type,
    detection_data
):

    event = {

        "event":
            event_type,

        "source":
            SOURCE,

        "personCount":
            detection_data.get(
                "personCount",
                0
            ),

        "detections":
            detection_data.get(
                "detections",
                []
            ),

        "faces":
            detection_data.get(
                "faces",
                []
            ),

        "securityState":
            detection_data.get(
                "securityState",
                "NONE"
            ),

        "timestamp":
            detection_data.get(
                "timestamp"
            ),
    }

    try:

        event_queue.put_nowait(
            event
        )

    except queue.Full:

        print(
            "[EVENT] Queue full"
        )


# =========================================================
# SECURITY TRANSITIONS
# =========================================================

def process_security_state(
    new_state,
    detection_data
):

    global security_state
    global last_event_type
    global last_event_time

    if new_state == security_state:

        return

    previous = security_state

    security_state = new_state

    print(
        f"[VISION] Security state: "
        f"{previous} -> {new_state}"
    )

    event_type = None

    if new_state == "INTRUDER":

        event_type = (
            "INTRUDER_DETECTED"
        )

    elif new_state == "OWNER":

        event_type = (
            "OWNER_DETECTED"
        )

    elif new_state == "PERSON":

        event_type = (
            "PERSON_DETECTED"
        )

    if event_type is None:

        return

    now = time.time()

    if (
        event_type == last_event_type
        and
        now - last_event_time
        < ALERT_COOLDOWN
    ):

        return

    last_event_type = event_type

    last_event_time = now

    queue_event(
        event_type,
        detection_data
    )


# =========================================================
# AI WORKER
# =========================================================

def ai_worker():

    global latest_detections
    global latest_detection
    global running

    interval = (
        1.0 /
        max(YOLO_FPS, 0.1)
    )

    print(
        f"[AI] Worker started "
        f"target={YOLO_FPS} FPS"
    )

    counter = 0

    fps_start = time.time()

    while running:

        started = time.time()

        frame = get_frame()

        if frame is None:

            time.sleep(0.01)

            continue

        # -------------------------------------------------
        # YOLO
        # -------------------------------------------------

        try:

            detections = detect_persons(frame)

        except Exception as exc:

            print(
                f"[YOLO] ERROR: "
                f"{exc}"
            )

            detections = []

        person_count = len(
            detections
        )

        # -------------------------------------------------
        # Face results
        # -------------------------------------------------

        with ai_lock:

            faces = list(
                latest_faces
            )

        # -------------------------------------------------
        # Security
        # -------------------------------------------------

        state = determine_security_state(
            person_count,
            faces
        )

        timestamp = (
            datetime.now(
                timezone.utc
            ).isoformat()
        )

        data = {

            "personCount":
                person_count,

            "detections":
                detections,

            "faces":
                faces,

            "securityState":
                state,

            "timestamp":
                timestamp,

            "source":
                SOURCE
        }

        with ai_lock:

            latest_detections = detections

            latest_detection = data

        process_security_state(
            state,
            data
        )

        counter += 1

        elapsed_fps = (
            time.time() -
            fps_start
        )

        if elapsed_fps >= 5:

            actual_fps = (
                counter /
                elapsed_fps
            )

            print(
                f"[AI] Actual YOLO FPS: "
                f"{actual_fps:.1f}"
            )

            counter = 0

            fps_start = time.time()

        # -------------------------------------------------
        # DO NOT BLOCK THE CAMERA
        # -------------------------------------------------

        elapsed = (
            time.time() - started
        )

        remaining = (
            interval - elapsed
        )

        if remaining > 0:

            time.sleep(
                remaining
            )


# =========================================================
# EVENT SENDER
# =========================================================

def event_sender():

    print(
        "[EVENT] Sender started"
    )

    session = requests.Session()

    while running:

        try:

            event = event_queue.get(
                timeout=0.5
            )

        except queue.Empty:

            continue

        try:

            response = session.post(

                NODE_VISION_EVENT_URL,

                json=event,

                timeout=1.0

            )

            print(
                f"[EVENT] "
                f"{event['event']} "
                f"HTTP {response.status_code}"
            )

        except requests.RequestException as exc:

            print(
                f"[EVENT] Send failed: "
                f"{exc}"
            )

        finally:

            event_queue.task_done()


# =========================================================
# DRAW AI OVERLAY
# =========================================================

def draw_overlay(frame):

    output = frame.copy()

    with ai_lock:

        detections = list(
            latest_detections
        )

        faces = list(
            latest_faces
        )

        state = security_state

    # -----------------------------------------------------
    # Person boxes
    # -----------------------------------------------------

    for detection in detections:

        box = detection["box"]

        x = box["x"]
        y = box["y"]

        w = box["width"]
        h = box["height"]

        confidence = detection[
            "confidence"
        ]

        cv2.rectangle(
            output,
            (x, y),
            (x + w, y + h),
            (0, 255, 0),
            2
        )

        cv2.putText(
            output,
            f"PERSON {confidence:.2f}",
            (
                x,
                max(y - 8, 20)
            ),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.5,
            (0, 255, 0),
            2
        )

    # -----------------------------------------------------
    # Faces
    # -----------------------------------------------------

    for face in faces:

        box = face["box"]

        x = box["x"]
        y = box["y"]

        w = box["width"]
        h = box["height"]

        known = face.get(
            "known",
            False
        )

        identity = face.get(
            "identity"
        )

        confidence = face.get(
            "confidence",
            0
        )

        if known:

            label = (
                f"{identity} "
                f"{confidence:.2f}"
            )

        else:

            label = (
                f"UNKNOWN "
                f"{confidence:.2f}"
            )

        cv2.rectangle(
            output,
            (x, y),
            (x + w, y + h),
            (255, 0, 0),
            2
        )

        cv2.putText(
            output,
            label,
            (
                x,
                max(y - 8, 20)
            ),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.55,
            (255, 0, 0),
            2
        )

    # -----------------------------------------------------
    # Security state
    # -----------------------------------------------------

    cv2.putText(
        output,
        f"SECURITY: {state}",
        (15, 30),
        cv2.FONT_HERSHEY_SIMPLEX,
        0.75,
        (0, 255, 0),
        2
    )

    return output


# =========================================================
# STREAM
# =========================================================

def generate_stream():

    while True:

        frame = get_frame()

        if frame is None:

            time.sleep(0.01)

            continue

        # -------------------------------------------------
        # IMPORTANT:
        #
        # Stream uses the newest camera frame.
        #
        # AI is NOT required to produce this frame.
        # -------------------------------------------------

        output = draw_overlay(
            frame
        )

        ok, jpeg = cv2.imencode(

            ".jpg",

            output,

            [
                cv2.IMWRITE_JPEG_QUALITY,
                JPEG_QUALITY
            ]

        )

        if not ok:

            continue

        data = jpeg.tobytes()

        yield (

            b"--frame\r\n"

            b"Content-Type: image/jpeg\r\n"

            b"Content-Length: "
            + str(len(data)).encode()
            + b"\r\n\r\n"

            + data

            + b"\r\n"

        )

        # Do NOT sleep here.
        #
        # The browser controls the stream rate.
        # The capture thread always provides the newest frame.


@app.get("/stream")
def stream():

    return Response(

        generate_stream(),

        mimetype=(
            "multipart/x-mixed-replace;"
            " boundary=frame"
        )

    )


# =========================================================
# DETECTION API
# =========================================================

@app.get("/api/detection")
def detection():

    with ai_lock:

        data = dict(
            latest_detection
        )

    return jsonify({

        "success": True,

        **data

    })


# =========================================================
# HEALTH
# =========================================================

@app.get("/health")
def health():

    with frame_lock:

        camera_available = (
            latest_frame is not None
        )

    return jsonify({

        "success": True,

        "service":
            "vision",

        "enabled":
            VISION_ENABLED,

        "running":
            running,

        "source":
            SOURCE,

        "cameraIndex":
            CAMERA_INDEX,

        "resolution":
            f"{CAMERA_WIDTH}x{CAMERA_HEIGHT}",

        "yoloTargetFPS":
            YOLO_FPS,

        "faceTargetFPS":
            FACE_FPS,

        "cameraAvailable":
            camera_available,

        "securityState":
            security_state,

    })


# =========================================================
# MAIN
# =========================================================

def main():

    global model
    global running

    print()
    print(
        "=========================================="
    )
    print(
        "       MECHX4 VISION ENGINE v2"
    )
    print(
        "=========================================="
    )
    print()

    if not VISION_ENABLED:

        print(
            "[VISION] Disabled"
        )

        app.run(
            host="127.0.0.1",
            port=PORT,
            threaded=True
        )

        return

    print(
        f"[VISION] Camera: {CAMERA_INDEX}"
    )

    print(
        f"[VISION] Resolution: "
        f"{CAMERA_WIDTH}x{CAMERA_HEIGHT}"
    )

    print(
        f"[VISION] YOLO target: "
        f"{YOLO_FPS} FPS"
    )

    print(
        f"[VISION] Face target: "
        f"{FACE_FPS} FPS"
    )

    print()

    # -----------------------------------------------------
    # YOLO
    # -----------------------------------------------------

    print(
        "[VISION] Loading YOLO..."
    )

    model = YOLO(
        MODEL_NAME
    )

    print(
        "[VISION] YOLO ready"
    )

    # -----------------------------------------------------
    # Face database
    # -----------------------------------------------------

    if FACE_ENABLED:

        print(
            "[FACE] Loading owner database..."
        )

        load_owner_faces()

        print(
            "[FACE] Owner database ready"
        )

    # -----------------------------------------------------
    # Camera
    # -----------------------------------------------------

    if not open_camera():

        print(
            "[VISION] Cannot start camera"
        )

        return

    running = True

    # -----------------------------------------------------
    # Workers
    # -----------------------------------------------------

    workers = [

        threading.Thread(
            target=camera_loop,
            daemon=True,
            name="Camera"
        ),

        threading.Thread(
            target=ai_worker,
            daemon=True,
            name="YOLO"
        ),

        threading.Thread(
            target=event_sender,
            daemon=True,
            name="Events"
        ),

    ]

    if FACE_ENABLED:

        workers.append(

            threading.Thread(
                target=face_worker,
                daemon=True,
                name="Face"
            )

        )

    for worker in workers:

        worker.start()

    print()

    print(
        "[VISION] Workers started"
    )

    print(
        f"[VISION] Stream: "
        f"http://127.0.0.1:{PORT}/stream"
    )

    print(
        f"[VISION] Detection: "
        f"http://127.0.0.1:{PORT}/api/detection"
    )

    print(
        f"[VISION] Health: "
        f"http://127.0.0.1:{PORT}/health"
    )

    print()

    try:

        app.run(

            host="127.0.0.1",

            port=PORT,

            threaded=True

        )

    finally:

        running = False

        if camera is not None:

            camera.release()

        print(
            "[VISION] Shutdown complete"
        )


# =========================================================
# ENTRY
# =========================================================

if __name__ == "__main__":

    main()