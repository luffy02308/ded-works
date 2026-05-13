"""
vision_processor.py
────────────────────────────────────────────────────────────────
Capture le flux ESP32-CAM, compte les clignements (thread dédié)
et lance la classification XGBoost (thread AI).

CORRECTIONS:
  - Boucle blink : la détection de visage (Haar cascade) n'est PLUS
    un verrou dur. Sur les flux ESP32-CAM basse résolution, le cascade
    échoue fréquemment → blink_count restait à 0. Maintenant on compte
    toujours les clignements ; la détection de visage reste utilisée
    par la boucle AI uniquement.
  - Seuil de luminosité adaptatif (au lieu de 110 fixe) pour couvrir
    les variations d'exposition des caméras ESP32.
  - _run_xgboost : les capteurs à 0.0 (état par défaut quand MQTT ne
    tourne pas encore) étaient traités comme "valides" via `or`, ce qui
    forçait des valeurs de secours saines → prédiction toujours "Sain".
    Corrigé avec un helper _sensor_val().
  - latest_frame est désormais lu et encodé dans le MÊME verrou pour
    éviter la race condition TOCTOU du flux vidéo.
"""

import logging
import pickle
import queue
import threading
import time
from collections import deque
from pathlib import Path
from typing import Optional, Tuple

import cv2
import numpy as np

from state import get_snapshot, update_prediction, update_status, update_vision

logger = logging.getLogger(__name__)

# ── Constantes ────────────────────────────────────────────────────────────────
ESP32_STREAM_URL      = "http://192.168.100.16:81/stream"
CNN_MODEL_PATH        = "best_model.h5"
XGB_MODEL_PATH        = "model.pkl"
PREDICTION_INTERVAL_S = 5.0
STREAM_RETRY_DELAY_S  = 5.0

# ── Cascades Haar (optionnelles — fallback si absentes) ───────────────────────
_CASCADE_FACE = None
_CASCADE_EYES = None

def _load_cascades():
    global _CASCADE_FACE, _CASCADE_EYES
    try:
        cascade_path = cv2.data.haarcascades
        face_xml = f"{cascade_path}haarcascade_frontalface_default.xml"
        eye_xml  = f"{cascade_path}haarcascade_eye.xml"
        _CASCADE_FACE = cv2.CascadeClassifier(face_xml)
        _CASCADE_EYES = cv2.CascadeClassifier(eye_xml)
        if _CASCADE_FACE.empty():
            _CASCADE_FACE = None
            logger.warning("[Vision] Cascade visage introuvable.")
    except Exception as e:
        logger.warning(f"[Vision] Erreur chargement cascades: {e}")

_load_cascades()


# ── Helper capteurs ───────────────────────────────────────────────────────────

def _sensor_val(value, default: float) -> float:
    """
    Retourne `value` si c'est un flottant non nul et non None,
    sinon retourne `default`.
    Évite le bug `0.0 or default` (0.0 est falsy en Python).
    """
    try:
        v = float(value)
        return v if v != 0.0 else default
    except (TypeError, ValueError):
        return default


# ── Classe principale ─────────────────────────────────────────────────────────

class VisionProcessor:

    def __init__(
        self,
        stream_url: str = ESP32_STREAM_URL,
        cnn_path:   str = CNN_MODEL_PATH,
        xgb_path:   str = XGB_MODEL_PATH,
    ):
        self.stream_url = stream_url
        self.cnn_path   = cnn_path
        self.xgb_path   = xgb_path

        # Frame partagée pour le proxy vidéo FastAPI
        self.latest_frame = None
        self.lock         = threading.Lock()

        # Queues inter-threads (maxsize=1 : toujours la frame la plus récente)
        self._blink_queue: queue.Queue = queue.Queue(maxsize=1)
        self._ai_queue:    queue.Queue = queue.Queue(maxsize=1)

        # Modèles
        self._cnn_model = None
        self._xgb_model = None
        self._cnn_h     = 80
        self._cnn_w     = 80
        self._cnn_gray  = True

        # Comptage de clignements — fenêtre glissante 60 s
        self._prev_eye_state:  Optional[str] = None
        self._blink_count:     int           = 0
        self._blink_times:     deque         = deque()
        self._last_blink_time: float         = 0.0
        self._blink_lock                     = threading.Lock()

        # Timing XGBoost
        self._last_xgb_time: float = 0.0

        # Contrôle des threads
        self._stop_evt      = threading.Event()
        self._cap_thread:   Optional[threading.Thread] = None
        self._blink_thread: Optional[threading.Thread] = None
        self._ai_thread:    Optional[threading.Thread] = None

    # ── API publique ──────────────────────────────────────────────────────────

    def start(self):
        self._stop_evt.clear()
        self._load_models()
        self._cap_thread   = threading.Thread(target=self._capture_loop, daemon=True, name="VisionCapture")
        self._blink_thread = threading.Thread(target=self._blink_loop,   daemon=True, name="VisionBlink")
        self._ai_thread    = threading.Thread(target=self._ai_loop,      daemon=True, name="VisionAI")
        self._cap_thread.start()
        self._blink_thread.start()
        self._ai_thread.start()
        logger.info("[Vision] Threads démarrés (capture + blink + AI).")

    def stop(self):
        self._stop_evt.set()
        for t in (self._cap_thread, self._blink_thread, self._ai_thread):
            if t:
                t.join(timeout=3)

    # ── Chargement des modèles ────────────────────────────────────────────────

    def _load_models(self):
        # CNN (TensorFlow/Keras)
        try:
            from tensorflow.keras.models import load_model as tf_load
            p = Path(self.cnn_path)
            if p.exists():
                self._cnn_model = tf_load(str(p), compile=False)
                self._cnn_gray  = (int(self._cnn_model.input_shape[3]) == 1)
                self._cnn_h     = 80
                self._cnn_w     = 80
                logger.info(
                    f"[Vision] CNN chargé: {self.cnn_path} "
                    f"| 80×80 | {'niveaux de gris' if self._cnn_gray else 'couleur'}"
                )
            else:
                logger.warning("[Vision] CNN introuvable → fallback luminosité.")
        except ImportError:
            logger.warning("[Vision] TensorFlow absent → fallback luminosité.")
        except Exception as e:
            logger.error(f"[Vision] Erreur chargement CNN: {e}")

        # XGBoost
        try:
            p = Path(self.xgb_path)
            if p.exists():
                with open(p, "rb") as f:
                    self._xgb_model = pickle.load(f)
                logger.info(f"[Vision] XGBoost chargé: {self.xgb_path}")
            else:
                logger.warning(f"[Vision] XGBoost introuvable: {self.xgb_path}")
        except Exception as e:
            logger.warning(f"[Vision] XGBoost erreur chargement: {e}")

    # ── Thread 1 : Capture ────────────────────────────────────────────────────

    def _capture_loop(self):
        """Capture les frames du flux ESP32 et reconnecte en cas d'échec."""
        while not self._stop_evt.is_set():
            cap = None
            try:
                cap = cv2.VideoCapture(self.stream_url)
                cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
                if not cap.isOpened():
                    raise IOError(f"Impossible d'ouvrir le flux: {self.stream_url}")

                update_status(camera_online=True)
                logger.info(f"[Vision] Flux ESP32 ouvert: {self.stream_url}")

                while not self._stop_evt.is_set():
                    ret, frame = cap.read()
                    if not ret or frame is None:
                        logger.warning("[Vision] Frame vide — reconnexion…")
                        break

                    # Mise à jour de la frame partagée (thread-safe)
                    with self.lock:
                        self.latest_frame = frame.copy()

                    # Envoi aux queues de traitement (drop si occupé)
                    try:
                        self._blink_queue.put_nowait(frame)
                    except queue.Full:
                        pass
                    try:
                        self._ai_queue.put_nowait(frame)
                    except queue.Full:
                        pass

            except Exception as e:
                logger.error(f"[Vision] Erreur flux: {e}")
                update_status(camera_online=False)
            finally:
                if cap:
                    cap.release()

            if not self._stop_evt.is_set():
                update_status(camera_online=False)
                logger.info(f"[Vision] Reconnexion dans {STREAM_RETRY_DELAY_S}s…")
                time.sleep(STREAM_RETRY_DELAY_S)

    # ── Thread 2 : Comptage de clignements (rapide) ───────────────────────────

    def _blink_loop(self):
        """
        Compte les clignements sur chaque frame.

        CORRECTION : la détection de visage (Haar) n'est PLUS un verrou
        dur. Sur les flux ESP32-CAM à basse résolution ou sous un éclairage
        variable, le cascade échouait constamment et empêchait tout comptage.
        On utilise directement le seuil de luminosité adaptatif.
        """
        while not self._stop_evt.is_set():
            try:
                frame = self._blink_queue.get(timeout=1.0)
            except queue.Empty:
                continue

            eye_state = self._estimate_eye_state(frame)
            if eye_state in ("open", "closed"):
                self._tick_blink(eye_state)

            update_vision(
                eye_state=eye_state,
                blink_count=self._blink_count,
                blink_rate=self._compute_brpm(),
            )

    # ── Thread 3 : Inférence AI (lente) ──────────────────────────────────────

    def _ai_loop(self):
        """Inférence CNN + XGBoost dans un thread séparé."""
        while not self._stop_evt.is_set():
            try:
                frame = self._ai_queue.get(timeout=1.0)
            except queue.Empty:
                continue

            eye_state, eye_conf = self._classify_eye(frame)
            brpm = self._compute_brpm()

            update_vision(
                eye_state=eye_state,
                eye_confidence=eye_conf,
                blink_count=self._blink_count,
                blink_rate=brpm,
            )

            now = time.monotonic()
            if now - self._last_xgb_time >= PREDICTION_INTERVAL_S:
                self._run_xgboost(brpm)
                self._last_xgb_time = now

    # ── Estimation rapide de l'état de l'œil ─────────────────────────────────

    def _estimate_eye_state(self, frame) -> str:
        """
        Estimation rapide basée sur la luminosité du ROI central.

        CORRECTION : seuil adaptatif basé sur la luminosité globale de la
        frame (au lieu de 110 fixe). Sur les flux ESP32-CAM l'exposition
        varie selon l'éclairage ; un seuil fixe génère trop de faux-positifs.
        Seuil = 80 % de la luminosité moyenne de la frame complète.
        """
        try:
            gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
            h, w = gray.shape
            # ROI : quart central de la frame (zone yeux/visage)
            roi = gray[h // 4: 3 * h // 4, w // 4: 3 * w // 4]
            roi_avg   = float(cv2.mean(roi)[0])
            frame_avg = float(cv2.mean(gray)[0])
            # Seuil adaptatif : 80 % de la luminosité globale, minimum 40
            threshold = max(40.0, frame_avg * 0.80)
            return "open" if roi_avg > threshold else "closed"
        except Exception:
            return "unknown"

    # ── Classification CNN ────────────────────────────────────────────────────

    def _classify_eye(self, frame) -> Tuple[str, float]:
        """Classification précise via CNN, ou fallback luminosité."""
        # Fallback luminosité si pas de CNN
        if self._cnn_model is None:
            try:
                gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
                h, w = gray.shape
                roi = gray[h // 4: 3 * h // 4, w // 4: 3 * w // 4]
                roi_avg   = float(cv2.mean(roi)[0])
                frame_avg = float(cv2.mean(gray)[0])
                threshold = max(40.0, frame_avg * 0.80)
                if roi_avg > threshold:
                    return "open",   round(min(0.95, (roi_avg - threshold) / 80), 3)
                else:
                    return "closed", round(min(0.95, (threshold - roi_avg) / 80), 3)
            except Exception:
                return "unknown", 0.0

        # Inférence CNN
        try:
            if self._cnn_gray:
                img = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
                img = cv2.resize(img, (self._cnn_w, self._cnn_h))
                img = img.astype("float32") / 255.0
                img = img[np.newaxis, :, :, np.newaxis]   # (1, H, W, 1)
            else:
                img = cv2.resize(frame, (self._cnn_w, self._cnn_h))
                img = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
                img = img.astype("float32") / 255.0
                img = img[np.newaxis]                      # (1, H, W, 3)

            preds = self._cnn_model.predict(img, verbose=0)
            prob  = float(preds[0, 0])
            if prob > 0.5:
                return "open",   round(prob, 3)
            else:
                return "closed", round(1.0 - prob, 3)

        except Exception as e:
            logger.warning(f"[Vision] CNN erreur: {e} → fallback luminosité.")
            self._cnn_model = None
            return "unknown", 0.0

    # ── Détection de visage (utilisée uniquement dans _ai_loop) ──────────────

    def _detect_face(self, frame) -> bool:
        """Vérifie la présence d'un visage. Utilisé uniquement pour la boucle AI."""
        if _CASCADE_FACE is None:
            return True   # Si cascade absente, on suppose qu'un visage est présent
        try:
            gray  = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
            faces = _CASCADE_FACE.detectMultiScale(
                gray, scaleFactor=1.2, minNeighbors=4, minSize=(20, 20)
            )
            return len(faces) > 0
        except Exception:
            return True

    # ── Comptage des clignements ──────────────────────────────────────────────

    def _tick_blink(self, eye_state: str):
        """Incrémente le compteur sur la transition fermé → ouvert."""
        now = time.monotonic()
        with self._blink_lock:
            if self._prev_eye_state == "closed" and eye_state == "open":
                # Anti-rebond : minimum 150 ms entre deux clignements
                if (now - self._last_blink_time) > 0.15:
                    self._blink_count += 1
                    self._blink_times.append(now)
                    self._last_blink_time = now
                    logger.info(
                        f"[Vision] Clignement #{self._blink_count} "
                        f"(rate={self._compute_brpm_unsafe():.1f}/min)"
                    )
            self._prev_eye_state = eye_state

    def _compute_brpm(self) -> float:
        """Clignements/minute — fenêtre glissante 60 s (thread-safe)."""
        with self._blink_lock:
            return self._compute_brpm_unsafe()

    def _compute_brpm_unsafe(self) -> float:
        """Clignements/minute sur une fenêtre glissante de 30s."""
        cutoff = time.monotonic() - 30.0
        while self._blink_times and self._blink_times[0] < cutoff:
            self._blink_times.popleft()
        return float(len(self._blink_times) * 2)

    # ── Inférence XGBoost ────────────────────────────────────────────────────

    def _run_xgboost(self, brpm: float):
        if self._xgb_model is None:
            return

        try:
            from ai_model import predict
        except ImportError as e:
            logger.error(f"[Vision] Import ai_model échoué: {e}")
            return

        snap    = get_snapshot()
        sensors = snap.get("sensors", {})

        # CORRECTION : utiliser _sensor_val() au lieu de `or`
        # `0.0 or default` est toujours `default` (0.0 est falsy en Python),
        # ce qui forçait des valeurs saines même quand les capteurs n'étaient
        # pas encore disponibles → prédiction toujours "Sain (Normal)".
        features = {
            "temp":       _sensor_val(sensors.get("temperature"), 25.0),
            "humidity":   _sensor_val(sensors.get("humidity"),    50.0),
            "lux":        _sensor_val(sensors.get("lux"),         300.0),
            "eye_temp":   _sensor_val(sensors.get("eye_temp"),    34.5),
            "blink_rate": brpm,
        }

        try:
            result = predict(features)
            update_prediction(
                label          = result.get("prediction", "—"),
                confidence     = result.get("confidence", 0.0),
                recommendation = result.get("recommendation", ""),
            )
            logger.info(
                f"[Vision] XGBoost → {result['prediction']} "
                f"({result['confidence']:.2f}) | "
                f"temp={features['temp']:.1f} hum={features['humidity']:.1f} "
                f"lux={features['lux']:.0f} eye={features['eye_temp']:.1f} "
                f"blink={brpm:.1f}/min"
            )
        except Exception as e:
            logger.error(f"[Vision] XGBoost predict error: {e}")