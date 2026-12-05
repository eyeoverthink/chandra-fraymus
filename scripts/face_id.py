"""Face fingerprints for Chandra's identity checks (server/media/looks/face-id.js).

stdin: {"detector": path, "recognizer": path, "images": [path, ...], "minScore": 0.8}
stdout: {"results": [{"path", "faces", "box": [x, y, w, h] | null, "score", "share", "feature": [128 floats] | null, "error"?}]}

The largest face found (YuNet, score >= minScore) is aligned on its eye/nose/mouth points and turned into SFace's
128-number feature. Only OpenCV and NumPy; nothing leaves the machine. Run with `python -P` (OpenCV is in the user site-packages, which -I would hide).
"""
import json
import sys

import cv2
import numpy as np


def main():
    req = json.load(sys.stdin)
    min_score = float(req.get("minScore", 0.8))
    det = cv2.FaceDetectorYN.create(req["detector"], "", (320, 320), min_score, 0.3, 5000)
    rec = cv2.FaceRecognizerSF.create(req["recognizer"], "")
    out = []
    for path in req["images"]:
        item = {"path": path, "faces": 0, "box": None, "score": None, "share": None, "feature": None}
        try:
            img = cv2.imdecode(np.fromfile(path, dtype=np.uint8), cv2.IMREAD_COLOR)
            if img is None:
                raise ValueError("not a picture OpenCV can read")
            h, w = img.shape[:2]
            # YuNet works best near 640 px on the long side; scale the found boxes back
            k = min(1.0, 960.0 / max(h, w))
            small = cv2.resize(img, (int(w * k), int(h * k))) if k < 1 else img
            det.setInputSize((small.shape[1], small.shape[0]))
            _, faces = det.detect(small)
            if faces is not None and len(faces):
                faces = faces.copy()
                faces[:, :14] /= k
                item["faces"] = int(len(faces))
                best = max(faces, key=lambda f: f[2] * f[3])
                aligned = rec.alignCrop(img, best)
                feat = rec.feature(aligned).flatten()
                # sharpness of the aligned face (variance of the Laplacian): a motion-blurred face cannot be judged
                item["sharpness"] = round(float(cv2.Laplacian(cv2.cvtColor(aligned, cv2.COLOR_BGR2GRAY), cv2.CV_64F).var()), 1)
                # head turn: how far the nose sits off the middle of the eyes, in eye distances (0 = facing the camera)
                ex, ey = (best[4] + best[6]) / 2, (best[5] + best[7]) / 2
                eye_dist = max(1e-6, float(np.hypot(best[6] - best[4], best[7] - best[5])))
                item["turn"] = round(float(abs(best[8] - ex)) / eye_dist, 3)
                item["box"] = [round(float(v), 1) for v in best[:4]]
                item["score"] = round(float(best[14]), 3)
                item["share"] = round(float(best[2] * best[3]) / float(w * h), 4)
                item["feature"] = [round(float(v), 6) for v in feat]
        except Exception as e:  # one bad file never stops the batch
            item["error"] = str(e)[:200]
        out.append(item)
    json.dump({"results": out}, sys.stdout)


if __name__ == "__main__":
    main()
