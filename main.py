"""
main.py
─────────────────────────────────────────────────────────────────
Point d'entrée FastAPI pour DED-Monitor v3.0

CORRECTIONS :
  - /api/video_feed : latest_frame était lu HORS verrou puis relu DEDANS
    (race TOCTOU). Le verrou couvre maintenant la lecture ET l'encodage.
  - Le fichier JS est servi en minuscules (app.js) pour éviter les
    problèmes de casse Linux (App.js ≠ app.js).
"""

from __future__ import annotations

import asyncio
import logging
import os
from collections import deque
from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncGenerator, Deque

import cv2
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from mqtt_client import MQTTClient
from state import broadcaster, get_snapshot, update_prediction, update_vision
from vision_processor import VisionProcessor

# ── Buffers applicatifs ───────────────────────────────────────────────────────
history_buffer: Deque[dict] = deque(maxlen=50)
last_history_ts: str        = ""
messages_store: list[dict]  = []

# ── Logging ───────────────────────────────────────────────────────────────────
logging.basicConfig(
    level   = logging.INFO,
    format  = "%(asctime)s  %(levelname)-8s  %(name)s — %(message)s",
    datefmt = "%H:%M:%S",
)
logger = logging.getLogger(__name__)


# ── Nettoyage artefacts ───────────────────────────────────────────────────────

def _cleanup_old_artifacts() -> None:
    root = Path(__file__).resolve().parent
    for pattern in ("*.log", "*.tmp", "*.temp"):
        for path in root.glob(pattern):
            try:
                path.unlink()
                logger.info("[Main] Supprime : %s", path.name)
            except Exception:
                pass
    for directory in ("tmp", "temp", "logs"):
        folder = root / directory
        if folder.is_dir():
            for item in folder.iterdir():
                try:
                    if item.is_file():
                        item.unlink()
                except Exception:
                    pass
            try:
                folder.rmdir()
            except Exception:
                pass


# ── Services ──────────────────────────────────────────────────────────────────

_mqtt_client = MQTTClient(
    host = os.getenv("MQTT_HOST", "192.168.100.4"),
    port = int(os.getenv("MQTT_PORT", "1883")),
)

_vision_processor = VisionProcessor(
    stream_url = os.getenv("CAM_STREAM", "http://192.168.100.16:81/stream"),
    cnn_path   = os.getenv("CNN_MODEL",  "best_model.h5"),
    xgb_path   = os.getenv("XGB_MODEL",  "model.pkl"),
)

WS_HEARTBEAT_TIMEOUT = 25.0

# ── Lifespan ──────────────────────────────────────────────────────────────────

@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncGenerator[None, None]:
    loop = asyncio.get_running_loop()
    broadcaster.set_loop(loop)

    _cleanup_old_artifacts()

    logger.info("[Main] Démarrage MQTT…")
    _mqtt_client.start()
    logger.info(
        "[Main] MQTT ready — host=%s:%s",
        _mqtt_client.host, _mqtt_client.port,
    )

    logger.info("[Main] Démarrage Vision…")
    _vision_processor.start()
    logger.info(
        "[Main] Vision ready — CNN=%s  XGB=%s",
        _vision_processor._cnn_model is not None,
        _vision_processor._xgb_model is not None,
    )

    _print_banner()
    yield

    logger.info("[Main] Arrêt des services…")
    _mqtt_client.stop()
    _vision_processor.stop()


# ── Application ───────────────────────────────────────────────────────────────

app = FastAPI(title="DED-Monitor API", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins     = ["*"],
    allow_credentials = True,
    allow_methods     = ["*"],
    allow_headers     = ["*"],
)

_STATIC_DIR = os.path.dirname(os.path.abspath(__file__))


@app.get("/", include_in_schema=False)
async def serve_frontend():
    return FileResponse(os.path.join(_STATIC_DIR, "ded_monitor.html"))


# Sert app.js (minuscules) — le fichier DOIT s'appeler app.js sur le disque
@app.get("/app.js", include_in_schema=False)
async def serve_appjs():
    return FileResponse(os.path.join(_STATIC_DIR, "app.js"))


app.mount("/static", StaticFiles(directory=_STATIC_DIR), name="static")


# ── Flux vidéo ────────────────────────────────────────────────────────────────

@app.get("/api/video_feed")
async def video_feed():
    """
    Proxy MJPEG du flux ESP32-CAM.

    CORRECTION (race TOCTOU) : latest_frame était d'abord lu HORS verrou
    (`frame = _vision_processor.latest_frame`), puis relu DEDANS
    (`cv2.imencode(…, _vision_processor.latest_frame, …)`).
    Entre les deux lectures, le thread de capture pouvait remplacer la
    frame → encodage d'une frame différente de celle testée.
    Maintenant la lecture ET l'encodage sont dans le MÊME bloc `with lock`.
    """
    async def generate():
        while True:
            encoded = None
            with _vision_processor.lock:
                frame = _vision_processor.latest_frame
                if frame is not None:
                    ret, buf = cv2.imencode(
                        ".jpg", frame,
                        [cv2.IMWRITE_JPEG_QUALITY, 80],
                    )
                    if ret:
                        encoded = buf.tobytes()

            if encoded is not None:
                yield (
                    b"--frame\r\n"
                    b"Content-Type: image/jpeg\r\n\r\n"
                    + encoded
                    + b"\r\n"
                )
            await asyncio.sleep(0.04)   # ~25 fps max

    return StreamingResponse(
        generate(),
        media_type="multipart/x-mixed-replace; boundary=frame",
    )


# ── REST ──────────────────────────────────────────────────────────────────────

def _sanitize(snap: dict) -> dict:
    snap.setdefault("sensors",    {})
    snap.setdefault("vision",     {})
    snap.setdefault("prediction", {})
    snap.setdefault("status",     {})

    s = snap["sensors"]
    s.setdefault("temperature", 0.0)
    s.setdefault("humidity",    0.0)
    s.setdefault("lux",         0.0)
    s.setdefault("eye_temp",    0.0)

    v = snap["vision"]
    v.setdefault("eye_state",             "unknown")
    v.setdefault("blink_count",           0)
    v.setdefault("blink_rate_per_minute", 0.0)

    p = snap["prediction"]
    p.setdefault("label",          "En attente")
    p.setdefault("confidence",     0.0)
    p.setdefault("recommendation", "")

    st = snap["status"]
    st.setdefault("camera_online",  False)
    st.setdefault("mqtt_connected", False)
    st.setdefault("last_update",    "")

    return snap


@app.get("/api/state")
async def api_state():
    global last_history_ts
    snap       = _sanitize(get_snapshot())
    current_ts = snap["status"].get("last_update", "")

    if current_ts and current_ts != last_history_ts:
        history_buffer.append({
            "timestamp":   current_ts,
            "temperature": snap["sensors"]["temperature"],
            "humidity":    snap["sensors"]["humidity"],
            "lux":         snap["sensors"]["lux"],
            "eye_temp":    snap["sensors"]["eye_temp"],
            "blink_rate":  snap["vision"]["blink_rate_per_minute"],
            "blink_count": snap["vision"]["blink_count"],
            "prediction":  snap["prediction"]["label"],
            "confidence":  snap["prediction"]["confidence"],
        })
        last_history_ts = current_ts

    return snap


@app.get("/api/history")
async def api_history(limit: int = 10):
    return list(history_buffer)[-limit:]


@app.get("/api/messages")
async def api_messages(patient_id: str):
    return [m for m in messages_store if m.get("patient_id") == patient_id]


@app.post("/api/messages")
async def api_send_message(payload: dict):
    messages_store.append(payload)
    return {"status": "created"}


@app.get("/api/health")
async def health():
    snap = get_snapshot()
    return {
        "status": "online",
        "mqtt":   snap.get("status", {}).get("mqtt_connected", False),
        "camera": snap.get("status", {}).get("camera_online",  False),
    }


# ── WebSocket ─────────────────────────────────────────────────────────────────

@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    await websocket.accept()
    queue: asyncio.Queue = asyncio.Queue(maxsize=100)
    broadcaster.add_subscriber(queue)
    try:
        await websocket.send_json(_sanitize(get_snapshot()))
        while True:
            try:
                msg = await asyncio.wait_for(queue.get(), timeout=WS_HEARTBEAT_TIMEOUT)
                await websocket.send_json(_sanitize(msg))
            except asyncio.TimeoutError:
                await websocket.send_json({"type": "ping"})
    except WebSocketDisconnect:
        logger.info("[WS] Client déconnecté")
    except Exception as exc:
        logger.warning("[WS] Erreur : %s", exc)
    finally:
        broadcaster.remove_subscriber(queue)


# ── Banner ────────────────────────────────────────────────────────────────────

def _print_banner() -> None:
    logger.info(
        "\n%s\n   DED-MONITOR BACKEND V3 — http://0.0.0.0:8000\n%s",
        "=" * 50, "=" * 50,
    )


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=False)