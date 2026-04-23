from __future__ import annotations

import json
import re
import socketserver
import threading
import time
from collections import deque
from datetime import datetime
from pathlib import Path
from typing import Any

import serial
import serial.tools.list_ports


DEFAULT_BAUD_RATE = 115200
DEFAULT_PPG_SAMPLE_RATE = 10.0
DEFAULT_IMU_SAMPLE_RATE = 50.0
NETWORK_STREAM_HOST = "0.0.0.0"
NETWORK_STREAM_PORT = 8766
MAX_PPG_SIGNAL_SAMPLES = 6000
MAX_IMU_SIGNAL_SAMPLES = 3000
MAX_RAW_LINES = 10
MAX_EVENTS = 500
MAX_INTERVALS = 240
MAX_STATUS_MESSAGES = 6

LOG_DIR = Path(__file__).resolve().parent.parent / "logs"

_RX_FREEFALL = re.compile(r"free-fall candidate.*svm=([-0-9.]+)", re.IGNORECASE)
_RX_IMPACT = re.compile(
    r"impact after free-fall.*duration=([0-9]+)\s*ms.*peak_svm=([-0-9.]+)",
    re.IGNORECASE,
)
_RX_PPG_STATUS = re.compile(r"PPG finger (detected|lost)", re.IGNORECASE)


class _NetworkStreamServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, server_address: tuple[str, int], service: "LiveSensorService") -> None:
        self.service = service
        super().__init__(server_address, _NetworkStreamHandler)


class _NetworkStreamHandler(socketserver.StreamRequestHandler):
    def handle(self) -> None:
        service: LiveSensorService = self.server.service
        client_host = self.client_address[0]
        service.begin_network_session(client_host)

        try:
            while True:
                raw_line = self.rfile.readline()
                if not raw_line:
                    break

                line_str = raw_line.decode("utf-8", errors="ignore").strip()
                if not line_str:
                    continue

                service.ingest_line(line_str, source="wifi")
        finally:
            service.end_network_session(client_host)


class LiveSensorService:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._serial: serial.Serial | None = None

        self._connected = False
        self._stream_source = "idle"
        self._port: str | None = None
        self._baud_rate = DEFAULT_BAUD_RATE
        self._last_error = ""
        self._network_client_host: str | None = None
        self._network_server_error = ""

        self._ppg_samples_received = 0
        self._imu_samples_received = 0
        self._last_ppg_timestamp_ms: int | None = None
        self._last_imu_timestamp_ms: int | None = None

        self._ppg_samples: deque[tuple[int, float, float]] = deque(maxlen=MAX_PPG_SIGNAL_SAMPLES)
        self._ppg_sample_intervals_ms: deque[int] = deque(maxlen=MAX_INTERVALS)
        self._imu_samples: deque[tuple[int, float, float, float, float, float, float, float]] = deque(
            maxlen=MAX_IMU_SIGNAL_SAMPLES
        )
        self._imu_sample_intervals_ms: deque[int] = deque(maxlen=MAX_INTERVALS)

        self._ppg_finger_detected = False
        self._status_messages: deque[str] = deque(maxlen=MAX_STATUS_MESSAGES)
        self._last_raw_lines: deque[str] = deque(maxlen=MAX_RAW_LINES)

        self._events: deque[dict[str, Any]] = deque(maxlen=MAX_EVENTS)
        self._event_seq = 0
        self._log_file: Path | None = None

        self._network_server: _NetworkStreamServer | None = None
        self._network_thread: threading.Thread | None = None
        self._start_network_listener()

    def _start_network_listener(self) -> None:
        try:
            self._network_server = _NetworkStreamServer((NETWORK_STREAM_HOST, NETWORK_STREAM_PORT), self)
            self._network_thread = threading.Thread(
                target=self._network_server.serve_forever,
                daemon=True,
                name="wifi-stream-listener",
            )
            self._network_thread.start()
            self._network_server_error = ""
        except OSError as exc:
            self._network_server = None
            self._network_thread = None
            self._network_server_error = f"Wi-Fi listener failed: {exc}"

    def list_ports(self) -> list[dict[str, str]]:
        return [
            {
                "device": port.device,
                "description": port.description,
            }
            for port in serial.tools.list_ports.comports()
        ]

    def _parse_ppg_line(self, line_str: str) -> tuple[int, float, float] | None:
        try:
            parts = line_str.strip().split(",")
            if len(parts) == 4 and parts[0].upper() == "PPG":
                return int(parts[1]), float(parts[2]), float(parts[3])

            if len(parts) == 3:
                return int(parts[0]), float(parts[1]), float(parts[2])
        except (ValueError, IndexError):
            return None

        return None

    def _parse_imu_line(
        self, line_str: str
    ) -> tuple[int, float, float, float, float, float, float, float] | None:
        try:
            parts = line_str.strip().split(",")
            if len(parts) != 9 or parts[0].upper() != "IMU":
                return None

            return (
                int(parts[1]),
                float(parts[2]),
                float(parts[3]),
                float(parts[4]),
                float(parts[5]),
                float(parts[6]),
                float(parts[7]),
                float(parts[8]),
            )
        except (ValueError, IndexError):
            return None

    def _parse_event(self, line_str: str) -> dict[str, Any] | None:
        stripped = line_str.lstrip("#").strip()
        if not stripped.upper().startswith("EVENT:"):
            return None

        payload = stripped[len("EVENT:") :].strip()

        freefall_match = _RX_FREEFALL.search(payload)
        if freefall_match:
            return {
                "type": "freefall",
                "svm": float(freefall_match.group(1)),
            }

        impact_match = _RX_IMPACT.search(payload)
        if impact_match:
            return {
                "type": "impact",
                "durationMs": int(impact_match.group(1)),
                "peakSvm": float(impact_match.group(2)),
            }

        return {
            "type": "raw",
            "message": payload,
        }

    def _parse_status(self, line_str: str) -> dict[str, Any] | None:
        stripped = line_str.lstrip("#").strip()
        if not stripped.upper().startswith("STATUS:"):
            return None

        payload = stripped[len("STATUS:") :].strip()
        status_match = _RX_PPG_STATUS.search(payload)
        if status_match:
            finger_detected = status_match.group(1).lower() == "detected"
            return {
                "type": "ppg_finger",
                "fingerDetected": finger_detected,
                "message": payload,
            }

        return {
            "type": "status",
            "message": payload,
        }

    def _clear_ppg_window(self) -> None:
        self._ppg_samples.clear()
        self._ppg_sample_intervals_ms.clear()
        self._last_ppg_timestamp_ms = None

    def _clear_imu_window(self) -> None:
        self._imu_samples.clear()
        self._imu_sample_intervals_ms.clear()
        self._last_imu_timestamp_ms = None

    def _clear_live_state(self) -> None:
        self._clear_ppg_window()
        self._clear_imu_window()
        self._status_messages.clear()
        self._last_raw_lines.clear()
        self._events.clear()
        self._event_seq = 0
        self._ppg_samples_received = 0
        self._imu_samples_received = 0
        self._ppg_finger_detected = False
        self._last_error = ""
        self._log_file = LOG_DIR / f"events-{datetime.now():%Y%m%d-%H%M%S}.jsonl"

    def _event_counts(self) -> dict[str, int]:
        counts = {"freefall": 0, "impact": 0, "raw": 0}
        for event in self._events:
            event_type = str(event.get("type", "raw"))
            counts[event_type] = counts.get(event_type, 0) + 1
        return counts

    def _estimate_sample_rate(self, intervals: deque[int], default_rate: float) -> float:
        if not intervals:
            return default_rate

        average_interval = sum(intervals) / len(intervals)
        if average_interval <= 0:
            return default_rate

        return 1000.0 / average_interval

    def _ppg_window_values(self, window_seconds: float, channel: str = "ir") -> list[float]:
        if not self._ppg_samples:
            return []

        latest_timestamp = self._ppg_samples[-1][0]
        cutoff = latest_timestamp - int(window_seconds * 1000)
        channel_index = 1 if channel == "ir" else 2
        return [row[channel_index] for row in self._ppg_samples if row[0] >= cutoff]

    def _imu_window(
        self, window_seconds: float
    ) -> list[tuple[int, float, float, float, float, float, float, float]]:
        if not self._imu_samples:
            return []

        latest_timestamp = self._imu_samples[-1][0]
        cutoff = latest_timestamp - int(window_seconds * 1000)
        return [row for row in self._imu_samples if row[0] >= cutoff]

    def _record_event(self, evt: dict[str, Any], raw_line: str) -> None:
        now_iso = datetime.now().isoformat(timespec="milliseconds")
        self._event_seq += 1
        record = {
            "seq": self._event_seq,
            "wallTime": now_iso,
            "deviceMs": self._last_imu_timestamp_ms,
            "raw": raw_line,
            **evt,
        }
        self._events.append(record)

        log_file = self._log_file
        if log_file is not None:
            try:
                with log_file.open("a", encoding="utf-8") as fh:
                    fh.write(json.dumps(record) + "\n")
            except Exception:
                pass

    def _handle_status(self, status: dict[str, Any], raw_line: str) -> None:
        message = status.get("message", raw_line)
        self._status_messages.append(message)

        if status.get("type") == "ppg_finger":
            self._ppg_finger_detected = bool(status.get("fingerDetected"))
            if not self._ppg_finger_detected:
                self._clear_ppg_window()

    def begin_network_session(self, client_host: str) -> None:
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        with self._lock:
            self._clear_live_state()
            self._stream_source = "wifi"
            self._network_client_host = client_host
            self._connected = True
            self._port = f"Wi-Fi stream ({client_host})"

    def end_network_session(self, client_host: str) -> None:
        with self._lock:
            if self._stream_source == "wifi" and self._network_client_host == client_host:
                self._connected = False
                self._port = None
                self._network_client_host = None
                self._stream_source = "idle"

    def ingest_line(self, line_str: str, source: str) -> None:
        with self._lock:
            self._last_raw_lines.append(line_str)

            if source == "wifi":
                self._stream_source = "wifi"
                self._connected = True
                if self._network_client_host:
                    self._port = f"Wi-Fi stream ({self._network_client_host})"

            if line_str.startswith("#"):
                status = self._parse_status(line_str)
                if status is not None:
                    self._handle_status(status, line_str)
                    return

                event = self._parse_event(line_str)
                if event is not None:
                    self._record_event(event, line_str)
                    return

                return

            ppg_row = self._parse_ppg_line(line_str)
            if ppg_row is not None:
                timestamp_ms, ir_val, red_val = ppg_row
                if self._last_ppg_timestamp_ms is not None:
                    diff = timestamp_ms - self._last_ppg_timestamp_ms
                    if 1 <= diff <= 1000:
                        self._ppg_sample_intervals_ms.append(diff)

                self._last_ppg_timestamp_ms = timestamp_ms
                self._ppg_samples.append((timestamp_ms, ir_val, red_val))
                self._ppg_samples_received += 1
                self._ppg_finger_detected = True
                self._last_error = ""
                return

            imu_row = self._parse_imu_line(line_str)
            if imu_row is not None:
                timestamp_ms = imu_row[0]
                if self._last_imu_timestamp_ms is not None:
                    diff = timestamp_ms - self._last_imu_timestamp_ms
                    if 1 <= diff <= 1000:
                        self._imu_sample_intervals_ms.append(diff)

                self._last_imu_timestamp_ms = timestamp_ms
                self._imu_samples.append(imu_row)
                self._imu_samples_received += 1
                self._last_error = ""

    def connect(self, port: str, baud_rate: int = DEFAULT_BAUD_RATE) -> dict[str, Any]:
        self.disconnect()

        try:
            serial_conn = serial.Serial(port, baud_rate, timeout=0.1)
            serial_conn.reset_input_buffer()
        except Exception as exc:
            with self._lock:
                self._last_error = f"Connection failed: {exc}"
                self._connected = False
                self._port = None
            return self.status()

        LOG_DIR.mkdir(parents=True, exist_ok=True)
        with self._lock:
            self._serial = serial_conn
            self._connected = True
            self._stream_source = "serial"
            self._port = port
            self._baud_rate = baud_rate
            self._clear_live_state()

        self._stop_event.clear()
        self._thread = threading.Thread(target=self._reader_loop, daemon=True)
        self._thread.start()
        return self.status()

    def disconnect(self) -> dict[str, Any]:
        self._stop_event.set()

        thread = self._thread
        serial_conn = self._serial
        self._thread = None
        self._serial = None

        if thread and thread.is_alive():
            thread.join(timeout=1.0)

        if serial_conn:
            try:
                if serial_conn.is_open:
                    serial_conn.close()
            except Exception:
                pass

        with self._lock:
            if self._stream_source == "serial":
                self._connected = False
                self._port = None
                self._stream_source = "idle"

        return self.status()

    def reset_buffer(self) -> dict[str, Any]:
        with self._lock:
            self._clear_live_state()
            if self._stream_source == "wifi" and self._network_client_host:
                self._connected = True
                self._port = f"Wi-Fi stream ({self._network_client_host})"
            elif self._stream_source == "serial" and self._serial is not None:
                self._connected = True
            else:
                self._connected = False
                self._port = None
                self._stream_source = "idle"

        return self.status()

    def _reader_loop(self) -> None:
        while not self._stop_event.is_set():
            serial_conn = self._serial
            if serial_conn is None:
                time.sleep(0.05)
                continue

            try:
                raw_line = serial_conn.readline()
                if not raw_line:
                    continue

                line_str = raw_line.decode("utf-8", errors="ignore").strip()
                if not line_str:
                    continue

                self.ingest_line(line_str, source="serial")
            except Exception as exc:
                with self._lock:
                    self._last_error = f"Read error: {exc}"
                    self._connected = False
                    if self._stream_source == "serial":
                        self._stream_source = "idle"
                break

    def frame(self, display_seconds: float = 10.0, prediction_seconds: float = 10.0) -> dict[str, Any]:
        with self._lock:
            ppg_sample_rate = self._estimate_sample_rate(
                self._ppg_sample_intervals_ms, DEFAULT_PPG_SAMPLE_RATE
            )
            imu_sample_rate = self._estimate_sample_rate(
                self._imu_sample_intervals_ms, DEFAULT_IMU_SAMPLE_RATE
            )

            display_signal = self._ppg_window_values(display_seconds, channel="ir")
            prediction_signal = self._ppg_window_values(prediction_seconds, channel="ir")
            target_samples = max(1, int(round(prediction_seconds * max(ppg_sample_rate, 1.0))))
            buffer_fill_percent = min(100, int(len(prediction_signal) / target_samples * 100))

            imu_window = self._imu_window(display_seconds)
            latest_imu = self._imu_samples[-1] if self._imu_samples else None
            event_counts = self._event_counts()

            latest_imu_dict = None
            if latest_imu is not None:
                ts, ax, ay, az, gx, gy, gz, svm = latest_imu
                latest_imu_dict = {
                    "timestampMs": ts,
                    "ax": ax,
                    "ay": ay,
                    "az": az,
                    "gx": gx,
                    "gy": gy,
                    "gz": gz,
                    "svm": svm,
                }

            return {
                "connected": self._connected,
                "streamSource": self._stream_source,
                "port": self._port,
                "baudRate": self._baud_rate,
                "sampleRate": round(ppg_sample_rate, 2),
                "ppgSampleRate": round(ppg_sample_rate, 2),
                "imuSampleRate": round(imu_sample_rate, 2),
                "samplesReceived": self._ppg_samples_received,
                "ppgSamplesReceived": self._ppg_samples_received,
                "imuSamplesReceived": self._imu_samples_received,
                "totalSamplesReceived": self._ppg_samples_received + self._imu_samples_received,
                "bufferFillPercent": buffer_fill_percent,
                "displaySignal": display_signal,
                "predictionSignal": prediction_signal,
                "ppgFingerDetected": self._ppg_finger_detected,
                "lastError": self._last_error or self._network_server_error,
                "lastRawLines": list(self._last_raw_lines),
                "statusMessages": list(self._status_messages),
                "ports": self.list_ports(),
                "networkListenPort": NETWORK_STREAM_PORT,
                "imu": {
                    "sampleRate": round(imu_sample_rate, 2),
                    "samplesReceived": self._imu_samples_received,
                    "latest": latest_imu_dict,
                    "svmSeries": [{"t": row[0], "svm": row[7]} for row in imu_window],
                },
                "events": list(self._events),
                "eventCounts": event_counts,
                "logFile": str(self._log_file) if self._log_file else None,
            }

    def status(self) -> dict[str, Any]:
        with self._lock:
            return {
                "connected": self._connected,
                "streamSource": self._stream_source,
                "port": self._port,
                "baudRate": self._baud_rate,
                "sampleRate": round(
                    self._estimate_sample_rate(self._ppg_sample_intervals_ms, DEFAULT_PPG_SAMPLE_RATE),
                    2,
                ),
                "ppgSampleRate": round(
                    self._estimate_sample_rate(self._ppg_sample_intervals_ms, DEFAULT_PPG_SAMPLE_RATE),
                    2,
                ),
                "imuSampleRate": round(
                    self._estimate_sample_rate(self._imu_sample_intervals_ms, DEFAULT_IMU_SAMPLE_RATE),
                    2,
                ),
                "samplesReceived": self._ppg_samples_received,
                "ppgSamplesReceived": self._ppg_samples_received,
                "imuSamplesReceived": self._imu_samples_received,
                "totalSamplesReceived": self._ppg_samples_received + self._imu_samples_received,
                "bufferFillPercent": 0,
                "ppgFingerDetected": self._ppg_finger_detected,
                "lastError": self._last_error or self._network_server_error,
                "lastRawLines": list(self._last_raw_lines),
                "statusMessages": list(self._status_messages),
                "ports": self.list_ports(),
                "eventCounts": self._event_counts(),
                "networkListenPort": NETWORK_STREAM_PORT,
                "logFile": str(self._log_file) if self._log_file else None,
            }
