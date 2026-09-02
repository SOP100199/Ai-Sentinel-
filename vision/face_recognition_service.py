import os
from pathlib import Path

import cv2
import numpy as np

from insightface.app import FaceAnalysis


BASE_DIR = Path(__file__).resolve().parent

FACE_DATABASE = Path(
    os.getenv(
        "FACE_DATABASE",
        str(BASE_DIR / "faces")
    )
)

MODEL_NAME = os.getenv(
    "FACE_MODEL",
    "buffalo_l"
)

THRESHOLD = float(
    os.getenv(
        "FACE_MATCH_THRESHOLD",
        "0.55"
    )
)

DET_SIZE = int(
    os.getenv(
        "FACE_DET_SIZE",
        "320"
    )
)


face_app = None

known_faces = {}


# =========================================================
# NORMALIZE
# =========================================================

def normalize(vector):

    vector = np.asarray(
        vector,
        dtype=np.float32
    )

    norm = np.linalg.norm(
        vector
    )

    if norm < 1e-8:
        return None

    return vector / norm


# =========================================================
# INITIALIZE
# =========================================================

def initialize():

    global face_app

    if face_app is not None:

        return


    print(
        f"[FACE] Loading {MODEL_NAME}"
    )


    face_app = FaceAnalysis(

        name=MODEL_NAME,

        providers=[
            "CPUExecutionProvider"
        ]
    )


    face_app.prepare(

        ctx_id=0,

        det_size=(
            DET_SIZE,
            DET_SIZE
        )
    )


# =========================================================
# LOAD DATABASE
# =========================================================

def load_owner_faces():

    initialize()

    known_faces.clear()


    if not FACE_DATABASE.exists():

        print(
            f"[FACE] Database missing: "
            f"{FACE_DATABASE}"
        )

        return


    for person_dir in sorted(
        FACE_DATABASE.iterdir()
    ):

        if not person_dir.is_dir():

            continue


        person =            person_dir.name.strip()


        embeddings = []


        for image_path in sorted(
            person_dir.iterdir()
        ):

            if image_path.suffix.lower() not in {

                ".jpg",
                ".jpeg",
                ".png",
                ".webp",
                ".bmp"
            }:

                continue


            image =                cv2.imread(
                    str(image_path)
                )


            if image is None:

                continue


            faces =                face_app.get(
                    image
                )


            if not faces:

                print(
                    f"[FACE] No face: "
                    f"{image_path.name}"
                )

                continue


            face =                max(
                    faces,

                    key=lambda x:
                    (
                        x.bbox[2] -
                        x.bbox[0]
                    ) *
                    (
                        x.bbox[3] -
                        x.bbox[1]
                    )
                )


            embedding =                normalize(
                    face.embedding
                )


            if embedding is not None:

                embeddings.append(
                    embedding
                )


        if embeddings:

            mean =                normalize(
                    np.mean(
                        embeddings,
                        axis=0
                    )
                )


            if mean is not None:

                known_faces[
                    person
                ] = mean


                print(
                    f"[FACE] Loaded: "
                    f"{person} "
                    f"({len(embeddings)} images)"
                )


    print(
        "[FACE] Authorized database:"
    )


    for name in known_faces:

        print(
            f"  ✓ {name}"
        )


# =========================================================
# RECOGNIZE
# =========================================================

def recognize_embedding(
    embedding
):

    embedding =        normalize(
            embedding
        )


    if embedding is None:

        return (
            "unknown",
            0.0,
            False
        )


    best_name = "unknown"

    best_score = -1.0


    for name, known in known_faces.items():

        score =            float(
                np.dot(
                    embedding,
                    known
                )
            )


        if score > best_score:

            best_score = score

            best_name = name


    if best_score >= THRESHOLD:

        return (
            best_name,
            best_score,
            True
        )


    return (
        "unknown",
        best_score,
        False
    )


# =========================================================
# FRAME RECOGNITION
# =========================================================

def recognize_frame(frame):

    initialize()


    faces =face_app.get(
            frame
        )


    results = []


    for face in faces:

        bbox =            face.bbox.astype(int)


        name, score, known =            recognize_embedding(
                face.embedding
            )


        x1, y1, x2, y2 =            bbox.tolist()


        results.append({

            "box": {

                "x": int(x1),

                "y": int(y1),

                "width":
                    int(x2 - x1),

                "height":
                    int(y2 - y1)
            },

            "identity":
                name,

            "known":
                bool(known),

            "confidence":
                round(
                    float(score),
                    3
                )
        })


    return results