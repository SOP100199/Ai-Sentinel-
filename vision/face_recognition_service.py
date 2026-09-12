import os
from pathlib import Path

import cv2
import numpy as np
from insightface.app import FaceAnalysis

# =========================================================
# CONFIG
# =========================================================

BASE_DIR = Path(__file__).resolve().parent
FACE_DATABASE = Path(os.getenv("FACE_DATABASE", str(BASE_DIR / "faces")))

MODEL_NAME = os.getenv("FACE_MODEL", "buffalo_s")
THRESHOLD = float(os.getenv("FACE_MATCH_THRESHOLD", "0.55"))
DET_SIZE = int(os.getenv("FACE_DET_SIZE", "320"))
FACE_DEVICE = os.getenv("FACE_DEVICE", "auto").lower()

# =========================================================
# GLOBAL STATE
# =========================================================

face_app = None
known_faces = {}
_initialized = False

# =========================================================
# HELPERS
# =========================================================

def normalize(vector):
    vector = np.asarray(vector, dtype=np.float32)
    norm = np.linalg.norm(vector)
    if norm < 1e-8:
        return None
    return vector / norm


def get_providers():
    if FACE_DEVICE == "cpu":
        print("[FACE] CPU mode forced")
        return ["CPUExecutionProvider"]

    try:
        import onnxruntime as ort
        available = ort.get_available_providers()
        print("[FACE] ONNX providers:", available)

        if "CUDAExecutionProvider" in available:
            print("[FACE] Using NVIDIA CUDA")
            return ["CUDAExecutionProvider", "CPUExecutionProvider"]
    except Exception as error:
        print("[FACE] Provider detection error:", error)

    print("[FACE] CUDA unavailable - using CPU")
    return ["CPUExecutionProvider"]


def initialize():
    global face_app, _initialized

    if _initialized and face_app is not None:
        return

    print(f"[FACE] Loading model: {MODEL_NAME}")
    providers = get_providers()
    print("[FACE] Providers:", providers)

    face_app = FaceAnalysis(name=MODEL_NAME, providers=providers)

    use_gpu = "CUDAExecutionProvider" in providers
    face_app.prepare(ctx_id=0 if use_gpu else -1, det_size=(DET_SIZE, DET_SIZE))

    _initialized = True
    print("[FACE] Initialization complete")


# =========================================================
# LOAD OWNER FACES
# =========================================================

def load_owner_faces():
    initialize()
    known_faces.clear()

    if not FACE_DATABASE.exists():
        print(f"[FACE] Database missing: {FACE_DATABASE}")
        return

    print(f"[FACE] Loading database: {FACE_DATABASE}")

    for person_dir in sorted(FACE_DATABASE.iterdir()):
        if not person_dir.is_dir():
            continue

        person = person_dir.name.strip()
        if not person:
            continue

        embeddings = []

        for image_path in sorted(person_dir.iterdir()):
            if image_path.suffix.lower() not in {".jpg", ".jpeg", ".png", ".webp", ".bmp"}:
                continue

            image = cv2.imread(str(image_path))
            if image is None:
                print(f"[FACE] Could not read: {image_path.name}")
                continue

            try:
                faces = face_app.get(image)
            except Exception as error:
                print(f"[FACE] Error processing {image_path.name}:", error)
                continue

            if not faces:
                print(f"[FACE] No face: {image_path.name}")
                continue

            # Take the largest face
            face = max(faces, key=lambda x: (x.bbox[2] - x.bbox[0]) * (x.bbox[3] - x.bbox[1]))
            embedding = normalize(face.embedding)

            if embedding is not None:
                embeddings.append(embedding)

        if not embeddings:
            continue

        mean_embedding = normalize(np.mean(embeddings, axis=0))
        if mean_embedding is None:
            continue

        known_faces[person] = mean_embedding
        print(f"[FACE] Loaded: {person} ({len(embeddings)} images)")

    print("[FACE] Authorized database:")
    for name in known_faces:
        print(f"  ✓ {name}")
    print(f"[FACE] Total authorized users: {len(known_faces)}")


# =========================================================
# RECOGNITION
# =========================================================

def recognize_embedding(embedding):
    embedding = normalize(embedding)
    if embedding is None:
        return ("unknown", 0.0, False)

    if not known_faces:
        return ("unknown", 0.0, False)

    best_name = "unknown"
    best_score = -1.0

    for name, known in known_faces.items():
        score = float(np.dot(embedding, known))
        if score > best_score:
            best_score = score
            best_name = name

    if best_score >= THRESHOLD:
        return (best_name, best_score, True)

    return ("unknown", best_score, False)


def recognize_frame(frame):
    initialize()

    if frame is None or frame.size == 0:
        return []

    try:
        faces = face_app.get(frame)
    except Exception as error:
        print("[FACE] Detection error:", error)
        return []

    results = []
    for face in faces:
        bbox = face.bbox.astype(int)
        name, score, known = recognize_embedding(face.embedding)

        x1, y1, x2, y2 = bbox.tolist()

        results.append({
            "box": {
                "x": int(x1),
                "y": int(y1),
                "width": max(0, int(x2 - x1)),
                "height": max(0, int(y2 - y1)),
            },
            "identity": name,
            "known": bool(known),
            "confidence": round(float(score), 3),
        })

    return results