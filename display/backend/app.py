from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, ConfigDict, Field

from live_sensor import LiveSensorService
from predictor import UnifiedPredictor


class PredictionRequest(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    signal: list[float]
    sample_rate: float = Field(alias="sampleRate")
    mode: str | None = None


class LiveConnectionRequest(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    port: str
    baud_rate: int = Field(default=115200, alias="baudRate")


app = FastAPI(title="Wearable Display API", version="0.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

predictor = UnifiedPredictor(Path(__file__).resolve().parent / "models")
live_sensor = LiveSensorService()


@app.get("/api/health")
def health() -> dict:
    return {
        "status": "ok",
        "liveSensor": live_sensor.status(),
    }


@app.post("/api/predict")
def predict(payload: PredictionRequest) -> dict:
    result = predictor.predict(payload.signal, payload.sample_rate)
    if payload.mode:
        result["mode"] = payload.mode
    return result


@app.get("/api/live/status")
def live_status() -> dict:
    return live_sensor.status()


@app.get("/api/live/frame")
def live_frame(display_seconds: float = 10.0, prediction_seconds: float = 10.0) -> dict:
    return live_sensor.frame(display_seconds=display_seconds, prediction_seconds=prediction_seconds)


@app.post("/api/live/connect")
def live_connect(payload: LiveConnectionRequest) -> dict:
    return live_sensor.connect(payload.port, payload.baud_rate)


@app.post("/api/live/disconnect")
def live_disconnect() -> dict:
    return live_sensor.disconnect()


@app.post("/api/live/reset")
def live_reset() -> dict:
    return live_sensor.reset_buffer()
