from pathlib import Path

import cv2

from face_recognition_service import load_owner_faces, recognize_frame

BASE = Path(__file__).resolve().parent


load_owner_faces()


camera = cv2.VideoCapture(0)


print("Press Q to quit.")


while True:

    ok, frame = camera.read()

    if not ok:

        continue

    faces = recognize_frame(frame)

    for face in faces:

        box = face["box"]

        x = box["x"]

        y = box["y"]

        w = box["width"]

        h = box["height"]

        label = f'{face["identity"]} ' f'{face["confidence"]:.2f}'

        cv2.rectangle(frame, (x, y), (x + w, y + h), (255, 255, 255), 2)

        cv2.putText(
            frame, label, (x, y - 10), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (255, 255, 255), 2
        )

    cv2.imshow("AI Sentinel Face Test", frame)

    if (cv2.waitKey(1) & 0xFF) == ord("q"):

        break


camera.release()

cv2.destroyAllWindows()
