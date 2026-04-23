import { startTransition, useDeferredValue, useEffect, useRef, useState } from "react";
import MotionGraph from "./components/MotionGraph";
import SignalGraph from "./components/SignalGraph";
import { createSimulator, modeOptions, nextChunk, resetSimulator } from "./lib/simulator";

const SAMPLE_RATE = 100;
const DEFAULT_LIVE_SAMPLE_RATE = 10;
const DEFAULT_IMU_SAMPLE_RATE = 50;
const DISPLAY_SECONDS = 10;
const PREDICTION_SECONDS = 10;
const CHUNK_MS = 120;
const CHUNK_SAMPLES = Math.round((SAMPLE_RATE * CHUNK_MS) / 1000);
const LIVE_POLL_MS = 450;
const DIRECT_API_BASE = import.meta.env.VITE_API_BASE || "";

const SOURCE_OPTIONS = [
  { value: "synthetic", label: "Synthetic simulator" },
  { value: "live", label: "Live sensor" },
];
const MODES = modeOptions();
const LIVE_MODE = {
  label: "Live wearable stream",
  summary:
    "Stream the combined ESP32 firmware into one dashboard so the PPG models and MPU6050 fall outputs update together.",
  stressHint:
    "Connect the ESP serial device, keep a finger steady on the MAX30102, and move the wearable when you want to validate fall events.",
};
const INITIAL_CONTROLS = {
  mode: "regular",
  intensity: 55,
  baseRate: 72,
  noise: 14,
  arrhythmiaBias: 18,
};
const EMPTY_LIVE_SENSOR = {
  connected: false,
  streamSource: "idle",
  port: "",
  baudRate: 115200,
  sampleRate: DEFAULT_LIVE_SAMPLE_RATE,
  ppgSampleRate: DEFAULT_LIVE_SAMPLE_RATE,
  imuSampleRate: DEFAULT_IMU_SAMPLE_RATE,
  samplesReceived: 0,
  ppgSamplesReceived: 0,
  imuSamplesReceived: 0,
  totalSamplesReceived: 0,
  bufferFillPercent: 0,
  displaySignal: [],
  predictionSignal: [],
  ppgFingerDetected: false,
  lastError: "",
  lastRawLines: [],
  statusMessages: [],
  ports: [],
  imu: {
    sampleRate: DEFAULT_IMU_SAMPLE_RATE,
    samplesReceived: 0,
    latest: null,
    svmSeries: [],
  },
  events: [],
  eventCounts: {
    freefall: 0,
    impact: 0,
    raw: 0,
  },
  logFile: "",
};

function StatCard({ label, value, detail, accent = "cyan" }) {
  return (
    <div className={`stat-card stat-card-${accent}`}>
      <p className="stat-label">{label}</p>
      <div className="stat-value">{value}</div>
      <p className="stat-detail">{detail}</p>
    </div>
  );
}

function ModelCard({ title, status, confidence, detail, tone }) {
  return (
    <div className={`model-card tone-${tone}`}>
      <div className="model-card-head">
        <p className="eyebrow">{title}</p>
        <span className={`status-pill tone-${tone}`}>{status}</span>
      </div>
      <div className="model-confidence">{confidence}</div>
      <p className="model-detail">{detail}</p>
    </div>
  );
}

function fmtMetric(value, digits = 1, fallback = "--") {
  if (value === null || value === undefined || Number.isNaN(Number(value))) {
    return fallback;
  }

  return Number(value).toFixed(digits);
}

function formatEventTime(wallTime) {
  if (!wallTime) {
    return "recently";
  }

  const parsed = new Date(wallTime);
  if (Number.isNaN(parsed.getTime())) {
    return wallTime;
  }

  return parsed.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function buildLiveSummary(liveSensor) {
  if (!liveSensor.connected) {
    return LIVE_MODE.summary;
  }

  const ppgRate = Math.max(1, liveSensor.ppgSampleRate || DEFAULT_LIVE_SAMPLE_RATE);
  const imuRate = Math.max(1, liveSensor.imuSampleRate || DEFAULT_IMU_SAMPLE_RATE);
  return `Streaming PPG at ${ppgRate.toFixed(1)} Hz and motion at ${imuRate.toFixed(1)} Hz from ${liveSensor.port}.`;
}

function buildLiveHint(liveSensor) {
  if (!liveSensor.connected) {
    return LIVE_MODE.stressHint;
  }

  if (!liveSensor.ppgFingerDetected) {
    return "Motion monitoring is live. Place a finger on the MAX30102 so the heart-rate and model window can refill.";
  }

  return `PPG buffer ${liveSensor.bufferFillPercent}% filled while fall detection watches the shared IMU stream in parallel.`;
}

function buildFallOutput(inputSource, liveSensor, latestEvent, eventCounts) {
  if (inputSource !== "live") {
    return {
      tone: "calm",
      status: "Live only",
      confidence: "Combined mode preview",
      detail: "Fall outputs appear when the combined ESP32 stream is connected in live mode.",
    };
  }

  if (!liveSensor.connected) {
    return {
      tone: "calm",
      status: "Standby",
      confidence: "No live motion stream",
      detail: "Connect the wearable stream to monitor free-fall and impact events.",
    };
  }

  if (!latestEvent) {
    return {
      tone: "calm",
      status: "Monitoring",
      confidence: `${eventCounts.impact ?? 0} impacts / ${eventCounts.freefall ?? 0} free-falls`,
      detail: "Watching SVM against the 0.5 g free-fall gate and 2.5 g impact gate.",
    };
  }

  if (latestEvent.type === "impact") {
    return {
      tone: "danger",
      status: "Impact detected",
      confidence: `${eventCounts.impact ?? 0} impacts / ${eventCounts.freefall ?? 0} free-falls`,
      detail: `Latest impact peaked at ${fmtMetric(latestEvent.peakSvm, 3)} g after ${latestEvent.durationMs} ms at ${formatEventTime(latestEvent.wallTime)}.`,
    };
  }

  if (latestEvent.type === "freefall") {
    return {
      tone: "alert",
      status: "Free-fall candidate",
      confidence: `${eventCounts.impact ?? 0} impacts / ${eventCounts.freefall ?? 0} free-falls`,
      detail: `Latest candidate dropped to ${fmtMetric(latestEvent.svm, 3)} g at ${formatEventTime(latestEvent.wallTime)}.`,
    };
  }

  return {
    tone: "calm",
    status: "Monitoring",
    confidence: `${eventCounts.impact ?? 0} impacts / ${eventCounts.freefall ?? 0} free-falls`,
    detail: latestEvent.message || latestEvent.raw || "Motion stream is active.",
  };
}

export default function App() {
  const simulatorRef = useRef(createSimulator(SAMPLE_RATE));
  const predictionLockRef = useRef(false);
  const lastPredictionAtRef = useRef(0);

  const [inputSource, setInputSource] = useState("synthetic");
  const [controls, setControls] = useState(INITIAL_CONTROLS);
  const [selectedPort, setSelectedPort] = useState("");
  const [liveSensor, setLiveSensor] = useState(EMPTY_LIVE_SENSOR);
  const [running, setRunning] = useState(true);
  const [signalBuffer, setSignalBuffer] = useState([]);
  const [displayBuffer, setDisplayBuffer] = useState([]);
  const [heartRate, setHeartRate] = useState(INITIAL_CONTROLS.baseRate);
  const [activeSampleRate, setActiveSampleRate] = useState(SAMPLE_RATE);
  const [modeSummary, setModeSummary] = useState(MODES[0].summary);
  const [stressHint, setStressHint] = useState(MODES[0].stressHint);
  const [prediction, setPrediction] = useState(null);
  const [predictStatus, setPredictStatus] = useState("warming");
  const [error, setError] = useState("");

  const deferredDisplayBuffer = useDeferredValue(displayBuffer);
  const currentMode = MODES.find((mode) => mode.value === controls.mode) ?? MODES[0];

  function syncLiveSensor(payload) {
    setLiveSensor((previous) => ({
      ...previous,
      ...payload,
      imu: {
        ...previous.imu,
        ...(payload.imu ?? {}),
      },
      eventCounts: {
        ...previous.eventCounts,
        ...(payload.eventCounts ?? {}),
      },
    }));

    setSelectedPort((previous) => {
      const ports = payload.ports ?? [];
      const devices = ports.map((port) => port.device);
      if (payload.port) {
        return payload.port;
      }
      if (previous && devices.includes(previous)) {
        return previous;
      }
      return devices[0] ?? "";
    });
  }

  function resetAnalysisWindow(
    nextSource = inputSource,
    nextMode = controls.mode,
    nextBaseRate = INITIAL_CONTROLS.baseRate,
    nextLiveSensor = liveSensor,
  ) {
    const nextModeConfig = MODES.find((mode) => mode.value === nextMode) ?? MODES[0];
    resetSimulator(simulatorRef.current);
    lastPredictionAtRef.current = 0;
    predictionLockRef.current = false;

    startTransition(() => {
      setSignalBuffer([]);
      setDisplayBuffer([]);
      setPrediction(null);
      setPredictStatus("warming");
      setError(
        nextSource === "live" && !nextLiveSensor.connected
          ? nextLiveSensor.lastError || "Connect the ESP sensor to start live monitoring."
          : "",
      );
      setHeartRate(nextSource === "synthetic" ? nextBaseRate : 0);
      setActiveSampleRate(
        nextSource === "synthetic"
          ? SAMPLE_RATE
          : Math.max(1, nextLiveSensor.ppgSampleRate || DEFAULT_LIVE_SAMPLE_RATE),
      );
      setModeSummary(
        nextSource === "synthetic" ? nextModeConfig.summary : buildLiveSummary(nextLiveSensor),
      );
      setStressHint(
        nextSource === "synthetic" ? nextModeConfig.stressHint : buildLiveHint(nextLiveSensor),
      );
    });
  }

  useEffect(() => {
    if (!DIRECT_API_BASE) {
      setPredictStatus("error");
      setError("Backend URL not configured. Start the app using run_wearable_display.bat.");
      return undefined;
    }

    async function checkBackend() {
      try {
        const response = await fetch(`${DIRECT_API_BASE}/api/health`, { method: "GET" });
        if (!response.ok) {
          throw new Error(`Health check returned ${response.status}`);
        }

        const payload = await response.json();
        if (payload.liveSensor) {
          syncLiveSensor(payload.liveSensor);
        }
      } catch (healthError) {
        setPredictStatus("error");
        setError(`Backend unavailable at ${DIRECT_API_BASE}`);
      }
    }

    checkBackend();
    return undefined;
  }, []);

  useEffect(() => {
    if (inputSource !== "synthetic" || !running) {
      return undefined;
    }

    const timer = window.setInterval(() => {
      const chunk = nextChunk(simulatorRef.current, controls.mode, controls, CHUNK_SAMPLES);
      const maxDisplaySamples = DISPLAY_SECONDS * SAMPLE_RATE;
      const maxPredictSamples = PREDICTION_SECONDS * SAMPLE_RATE;

      startTransition(() => {
        setActiveSampleRate(SAMPLE_RATE);
        setHeartRate(chunk.heartRate);
        setModeSummary(chunk.summary);
        setStressHint(chunk.stressHint);
        setDisplayBuffer((previous) => [...previous, ...chunk.values].slice(-maxDisplaySamples));
        setSignalBuffer((previous) => [...previous, ...chunk.values].slice(-maxPredictSamples));
      });
    }, CHUNK_MS);

    return () => window.clearInterval(timer);
  }, [controls, inputSource, running]);

  useEffect(() => {
    if (!DIRECT_API_BASE || inputSource !== "live") {
      return undefined;
    }

    let active = true;

    async function pollLiveSensor() {
      try {
        const endpoint = running
          ? `${DIRECT_API_BASE}/api/live/frame?display_seconds=${DISPLAY_SECONDS}&prediction_seconds=${PREDICTION_SECONDS}`
          : `${DIRECT_API_BASE}/api/live/status`;
        const response = await fetch(endpoint, { method: "GET" });
        if (!response.ok) {
          throw new Error(`Live sensor API returned ${response.status}`);
        }

        const payload = await response.json();
        if (!active) {
          return;
        }

        syncLiveSensor(payload);

        const nextSampleRate = Math.max(
          1,
          payload.ppgSampleRate || payload.sampleRate || DEFAULT_LIVE_SAMPLE_RATE,
        );
        startTransition(() => {
          setActiveSampleRate(nextSampleRate);
          setModeSummary(buildLiveSummary(payload));
          setStressHint(buildLiveHint(payload));
        });

        if (running && payload.connected) {
          startTransition(() => {
            setDisplayBuffer(payload.displaySignal ?? []);
            setSignalBuffer(payload.predictionSignal ?? []);
          });

          if (!payload.lastError) {
            setError("");
          }
        } else if (!payload.connected) {
          startTransition(() => {
            setDisplayBuffer([]);
            setSignalBuffer([]);
            setPrediction(null);
          });
          setPredictStatus(payload.lastError ? "error" : "warming");
          setError(payload.lastError || "Connect the ESP sensor to start live monitoring.");
        }
      } catch (requestError) {
        if (active) {
          setPredictStatus("error");
          setError(requestError.message);
        }
      }
    }

    pollLiveSensor();
    const timer = window.setInterval(pollLiveSensor, running ? LIVE_POLL_MS : 1400);

    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [inputSource, running]);

  useEffect(() => {
    if (!DIRECT_API_BASE) {
      return undefined;
    }

    if (inputSource === "live" && !liveSensor.connected) {
      return undefined;
    }

    const requiredSamples = Math.max(40, Math.round(PREDICTION_SECONDS * activeSampleRate));
    if (signalBuffer.length < requiredSamples || predictionLockRef.current) {
      if (signalBuffer.length < requiredSamples) {
        setPredictStatus("warming");
      }
      return undefined;
    }

    if (Date.now() - lastPredictionAtRef.current < 1200) {
      return undefined;
    }

    predictionLockRef.current = true;
    lastPredictionAtRef.current = Date.now();
    setPredictStatus("analyzing");

    const controller = new AbortController();

    async function fetchPrediction() {
      try {
        const response = await fetch(`${DIRECT_API_BASE}/api/predict`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            signal: signalBuffer,
            sampleRate: activeSampleRate,
            mode: inputSource === "synthetic" ? controls.mode : "live_sensor",
          }),
          signal: controller.signal,
        });

        if (!response.ok) {
          throw new Error(`Prediction API returned ${response.status}`);
        }

        const payload = await response.json();
        startTransition(() => {
          setPrediction(payload);
          setPredictStatus(payload.success ? "live" : "warming");
          setError(payload.success ? "" : payload.error ?? "Prediction unavailable");
          if (payload.success && payload.heartRate != null) {
            setHeartRate(payload.heartRate);
          }
        });
      } catch (requestError) {
        if (requestError.name !== "AbortError") {
          setPredictStatus("error");
          setError(requestError.message);
        }
      } finally {
        predictionLockRef.current = false;
      }
    }

    fetchPrediction();

    return () => controller.abort();
  }, [activeSampleRate, controls.mode, inputSource, liveSensor.connected, signalBuffer]);

  function updateControl(key, value) {
    if (key === "mode") {
      setControls((previous) => ({
        ...previous,
        [key]: value,
      }));
      resetAnalysisWindow(inputSource, value, controls.baseRate);
      return;
    }

    setControls((previous) => ({
      ...previous,
      [key]: value,
    }));
  }

  function updateSource(nextSource) {
    setInputSource(nextSource);
    resetAnalysisWindow(nextSource, controls.mode, controls.baseRate);
  }

  async function refreshLivePorts() {
    if (!DIRECT_API_BASE) {
      return;
    }

    try {
      const response = await fetch(`${DIRECT_API_BASE}/api/live/status`, { method: "GET" });
      if (!response.ok) {
        throw new Error(`Live status returned ${response.status}`);
      }

      const payload = await response.json();
      syncLiveSensor(payload);
      if (inputSource === "live") {
        startTransition(() => {
          setModeSummary(buildLiveSummary(payload));
          setStressHint(buildLiveHint(payload));
        });
      }
    } catch (requestError) {
      setPredictStatus("error");
      setError(requestError.message);
    }
  }

  async function connectLiveSensor() {
    if (!DIRECT_API_BASE) {
      return;
    }
    if (!selectedPort) {
      setPredictStatus("error");
      setError("Choose a COM port before connecting the live sensor.");
      return;
    }

    try {
      const response = await fetch(`${DIRECT_API_BASE}/api/live/connect`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          port: selectedPort,
          baudRate: 115200,
        }),
      });
      if (!response.ok) {
        throw new Error(`Live connect returned ${response.status}`);
      }

      const payload = await response.json();
      syncLiveSensor(payload);
      resetAnalysisWindow("live", controls.mode, controls.baseRate, payload);
      if (!payload.connected) {
        setPredictStatus("error");
        setError(payload.lastError || "Could not connect to the selected serial device.");
      }
    } catch (requestError) {
      setPredictStatus("error");
      setError(requestError.message);
    }
  }

  async function disconnectLiveSensor() {
    if (!DIRECT_API_BASE) {
      return;
    }

    try {
      const response = await fetch(`${DIRECT_API_BASE}/api/live/disconnect`, {
        method: "POST",
      });
      if (!response.ok) {
        throw new Error(`Live disconnect returned ${response.status}`);
      }

      const payload = await response.json();
      syncLiveSensor(payload);
      resetAnalysisWindow("live", controls.mode, controls.baseRate, payload);
    } catch (requestError) {
      setPredictStatus("error");
      setError(requestError.message);
    }
  }

  async function handleReset() {
    if (inputSource !== "live" || !DIRECT_API_BASE) {
      resetAnalysisWindow(inputSource, controls.mode, controls.baseRate);
      return;
    }

    try {
      const response = await fetch(`${DIRECT_API_BASE}/api/live/reset`, {
        method: "POST",
      });
      if (!response.ok) {
        throw new Error(`Live reset returned ${response.status}`);
      }

      const payload = await response.json();
      syncLiveSensor(payload);
      resetAnalysisWindow("live", controls.mode, controls.baseRate, payload);
    } catch (requestError) {
      setPredictStatus("error");
      setError(requestError.message);
    }
  }

  const rhythmTone =
    prediction?.rhythm?.status === "VEB" || prediction?.rhythm?.status === "SVEB"
      ? "danger"
      : "calm";
  const stressTone = prediction?.stress?.status === "Stressed" ? "alert" : "calm";
  const graphLabel =
    inputSource === "synthetic"
      ? currentMode.label
      : liveSensor.connected && liveSensor.port
        ? `Live wearable | ${liveSensor.port}`
        : LIVE_MODE.label;
  const sourceCopy =
    inputSource === "synthetic"
      ? "Switch between synthetic cardiac scenarios, tune the signal behavior, and watch the live models react to the waveform window in real time."
      : "Connect the combined ESP32 stream and watch heart rate, model outputs, and fall-detection telemetry update together.";
  const heartRateValue = heartRate > 0 ? `${heartRate.toFixed(0)} BPM` : "--";
  const backendDetail =
    error
    || (inputSource === "live"
      ? liveSensor.connected
        ? `PPG ${fmtMetric(liveSensor.ppgSampleRate, 1)} Hz and IMU ${fmtMetric(liveSensor.imuSampleRate, 1)} Hz on ${liveSensor.port}.`
        : "Connect the ESP serial feed to begin live inference."
      : "Waiting for enough beats before classifying.");
  const liveDebugLines = liveSensor.lastRawLines?.length ? liveSensor.lastRawLines : [];
  const isWirelessLive = liveSensor.streamSource === "wifi";
  const latestStatusMessage = liveSensor.statusMessages?.length
    ? liveSensor.statusMessages[liveSensor.statusMessages.length - 1]
    : "";
  const motionSeries = liveSensor.imu?.svmSeries ?? [];
  const latestImu = liveSensor.imu?.latest ?? null;
  const eventCounts = liveSensor.eventCounts ?? { freefall: 0, impact: 0, raw: 0 };
  const latestEvent = liveSensor.events?.length
    ? liveSensor.events[liveSensor.events.length - 1]
    : null;
  const fallOutput = buildFallOutput(inputSource, liveSensor, latestEvent, eventCounts);
  const eventFeed = liveSensor.events?.length ? [...liveSensor.events].slice(-6).reverse() : [];

  return (
    <div className="app-shell">
      <aside className="control-rail">
        <div>
          <p className="eyebrow">{inputSource === "synthetic" ? "Simulator control" : "Sensor control"}</p>
          <h1>Wearable review display</h1>
          <p className="rail-copy">{sourceCopy}</p>
        </div>

        <div className="control-group">
          <label htmlFor="inputSource">Signal source</label>
          <select
            id="inputSource"
            value={inputSource}
            onChange={(event) => updateSource(event.target.value)}
          >
            {SOURCE_OPTIONS.map((source) => (
              <option key={source.value} value={source.value}>
                {source.label}
              </option>
            ))}
          </select>
          <p className="field-help">
            {inputSource === "synthetic"
              ? "Use the synthetic generator for repeatable review scenarios."
              : "Use the combined ESP serial stream for one live heart plus motion dashboard."}
          </p>
        </div>

        {inputSource === "synthetic" ? (
          <>
            <div className="control-group">
              <label htmlFor="mode">Mode</label>
              <select
                id="mode"
                value={controls.mode}
                onChange={(event) => updateControl("mode", event.target.value)}
              >
                {MODES.map((mode) => (
                  <option key={mode.value} value={mode.value}>
                    {mode.label}
                  </option>
                ))}
              </select>
              <p className="field-help">{currentMode.summary}</p>
            </div>

            <div className="control-group">
              <label htmlFor="intensity">Intensity</label>
              <input
                id="intensity"
                type="range"
                min="0"
                max="100"
                value={controls.intensity}
                onChange={(event) => updateControl("intensity", Number(event.target.value))}
              />
              <span className="range-value">{controls.intensity}%</span>
            </div>

            <div className="control-group">
              <label htmlFor="baseRate">Base heart rate</label>
              <input
                id="baseRate"
                type="range"
                min="55"
                max="145"
                value={controls.baseRate}
                onChange={(event) => updateControl("baseRate", Number(event.target.value))}
              />
              <span className="range-value">{controls.baseRate} BPM</span>
            </div>

            <div className="control-group">
              <label htmlFor="noise">Noise / artifact</label>
              <input
                id="noise"
                type="range"
                min="0"
                max="40"
                value={controls.noise}
                onChange={(event) => updateControl("noise", Number(event.target.value))}
              />
              <span className="range-value">{controls.noise}%</span>
            </div>

            <div className="control-group">
              <label htmlFor="arrhythmiaBias">Arrhythmia bias</label>
              <input
                id="arrhythmiaBias"
                type="range"
                min="0"
                max="80"
                value={controls.arrhythmiaBias}
                onChange={(event) => updateControl("arrhythmiaBias", Number(event.target.value))}
              />
              <span className="range-value">{controls.arrhythmiaBias}%</span>
            </div>
          </>
        ) : (
          <>
            <div className="control-group">
              <label htmlFor="livePort">COM port</label>
              <select
                id="livePort"
                value={selectedPort}
                onChange={(event) => setSelectedPort(event.target.value)}
                disabled={!liveSensor.ports?.length}
              >
                {liveSensor.ports?.length ? (
                  liveSensor.ports.map((port) => (
                    <option key={port.device} value={port.device}>
                      {port.device} - {port.description}
                    </option>
                  ))
                ) : (
                  <option value="">No serial ports found</option>
                )}
              </select>
              <p className="field-help">
                {liveSensor.connected
                  ? isWirelessLive
                    ? `Wireless live stream connected from ${liveSensor.port}.`
                    : `Combined live stream connected on ${liveSensor.port}.`
                  : liveSensor.lastError || "Choose the ESP serial device and connect the live stream."}
              </p>
            </div>

            {isWirelessLive ? (
              <div className="note-card compact-note">
                <p className="eyebrow">Wireless link</p>
                <p>
                  The ESP is pushing data over Wi-Fi. COM port controls are not needed while the
                  wireless stream is active.
                </p>
              </div>
            ) : (
              <>
                <div className="rail-actions">
                  <button className="primary-button" type="button" onClick={connectLiveSensor}>
                    Connect
                  </button>
                  <button className="ghost-button" type="button" onClick={disconnectLiveSensor}>
                    Disconnect
                  </button>
                </div>

                <button className="ghost-button full-button" type="button" onClick={refreshLivePorts}>
                  Refresh ports
                </button>
              </>
            )}
          </>
        )}

        <div className="rail-actions">
          <button className="primary-button" type="button" onClick={() => setRunning((value) => !value)}>
            {running ? "Pause feed" : "Resume feed"}
          </button>
          <button className="ghost-button" type="button" onClick={handleReset}>
            Reset window
          </button>
        </div>

        <div className="note-card">
          <p className="eyebrow">{inputSource === "synthetic" ? "Expected behavior" : "Sensor status"}</p>
          <p>{stressHint}</p>

          {inputSource === "live" ? (
            <>
              <div className="sensor-meta">
                <span>{isWirelessLive ? "Source" : "Port"}</span>
                <strong>{liveSensor.port || selectedPort || "--"}</strong>
              </div>
              {isWirelessLive ? (
                <div className="sensor-meta">
                  <span>Wi-Fi ingest port</span>
                  <strong>{liveSensor.networkListenPort ?? 8766}</strong>
                </div>
              ) : null}
              <div className="sensor-meta">
                <span>PPG rate</span>
                <strong>{fmtMetric(liveSensor.ppgSampleRate, 1)} Hz</strong>
              </div>
              <div className="sensor-meta">
                <span>IMU rate</span>
                <strong>{fmtMetric(liveSensor.imuSampleRate, 1)} Hz</strong>
              </div>
              <div className="sensor-meta">
                <span>PPG samples</span>
                <strong>{liveSensor.ppgSamplesReceived ?? 0}</strong>
              </div>
              <div className="sensor-meta">
                <span>IMU samples</span>
                <strong>{liveSensor.imuSamplesReceived ?? 0}</strong>
              </div>
              <div className="sensor-meta">
                <span>Buffer</span>
                <strong>{liveSensor.bufferFillPercent ?? 0}%</strong>
              </div>
              <div className="sensor-meta">
                <span>Finger state</span>
                <strong>{liveSensor.ppgFingerDetected ? "Detected" : "Waiting"}</strong>
              </div>
              <div className="sensor-meta">
                <span>Fall events</span>
                <strong>{eventCounts.impact ?? 0} impacts</strong>
              </div>

              {latestStatusMessage ? <p className="status-inline">{latestStatusMessage}</p> : null}

              {liveDebugLines.length ? (
                <div className="sensor-debug">
                  {liveDebugLines.map((line, index) => (
                    <code key={`${line}-${index}`}>{line}</code>
                  ))}
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </aside>

      <main className="dashboard">
        <section className="hero-strip">
          <StatCard
            label="Current heart rate"
            value={heartRateValue}
            detail={modeSummary}
            accent="amber"
          />
          <StatCard
            label="Prediction window"
            value={`${PREDICTION_SECONDS}s`}
            detail={`Active PPG feed sampled at ${activeSampleRate.toFixed(1)} Hz.`}
          />
          <StatCard
            label="Backend status"
            value={
              predictStatus === "live"
                ? "Model live"
                : predictStatus === "analyzing"
                  ? "Analyzing"
                  : predictStatus === "error"
                    ? "API issue"
                    : "Warming up"
            }
            detail={backendDetail}
            accent={predictStatus === "error" ? "rose" : "cyan"}
          />
          <StatCard
            label="Motion monitor"
            value={
              inputSource !== "live"
                ? "Preview"
                : liveSensor.connected
                  ? latestEvent?.type === "impact"
                    ? "Impact"
                    : latestEvent?.type === "freefall"
                      ? "Free-fall"
                      : "Watching"
                  : "Standby"
            }
            detail={
              inputSource !== "live"
                ? "Live fall outputs appear in combined sensor mode."
                : liveSensor.connected
                  ? `${eventCounts.impact ?? 0} impacts / ${eventCounts.freefall ?? 0} free-falls recorded.`
                  : "Connect the combined stream to enable fall monitoring."
            }
            accent={latestEvent?.type === "impact" ? "rose" : "cyan"}
          />
        </section>

        <section className="main-grid">
          <div className="graph-panel">
            <SignalGraph values={deferredDisplayBuffer} modeLabel={graphLabel} sampleRate={activeSampleRate} />
          </div>

          <div className="model-panel">
            <ModelCard
              title="Rhythm model"
              status={prediction?.rhythm?.status ?? "Waiting"}
              confidence={
                prediction?.rhythm?.confidence != null
                  ? `${Math.round(prediction.rhythm.confidence * 100)}% confidence`
                  : inputSource === "live"
                    ? "Live buffer still filling"
                    : "Need more waveform history"
              }
              detail={
                prediction?.rhythm
                  ? `${prediction.rhythm.vebCount} suspected VEB beats in the current window.`
                  : inputSource === "live"
                    ? "The arrhythmia model will respond once the live serial buffer reaches the rolling window."
                    : "The arrhythmia model becomes active after the rolling window fills."
              }
              tone={rhythmTone}
            />

            <ModelCard
              title="Stress model"
              status={prediction?.stress?.status ?? "Waiting"}
              confidence={
                prediction?.stress?.confidence != null
                  ? `${Math.round(prediction.stress.confidence * 100)}% confidence`
                  : inputSource === "live"
                    ? "Live waveform still warming up"
                    : "Synthetic signal still warming up"
              }
              detail={
                prediction?.stress
                  ? "Stress classification is being derived from PP-interval features in the active window."
                  : inputSource === "live"
                    ? "The stress model will respond once enough live peaks have been captured."
                    : "The stress model will respond after enough synthetic beats have accumulated."
              }
              tone={stressTone}
            />

            <ModelCard
              title="Fall detection"
              status={fallOutput.status}
              confidence={fallOutput.confidence}
              detail={fallOutput.detail}
              tone={fallOutput.tone}
            />

            <div className="detail-card">
              <p className="eyebrow">Window diagnostics</p>
              <div className="detail-row">
                <span>Detected peaks</span>
                <strong>{prediction?.peakCount ?? "--"}</strong>
              </div>
              <div className="detail-row">
                <span>Valid intervals</span>
                <strong>{prediction?.intervalCount ?? "--"}</strong>
              </div>
              <div className="detail-row">
                <span>Mean PP</span>
                <strong>{prediction?.features?.meanPP ? `${prediction.features.meanPP} ms` : "--"}</strong>
              </div>
              <div className="detail-row">
                <span>SDNN</span>
                <strong>{prediction?.features?.sdnn ? `${prediction.features.sdnn} ms` : "--"}</strong>
              </div>
              <div className="detail-row">
                <span>RMSSD</span>
                <strong>{prediction?.features?.rmssd ? `${prediction.features.rmssd} ms` : "--"}</strong>
              </div>
            </div>
          </div>
        </section>

        <section className="support-grid">
          <div className="motion-panel">
            <div className="motion-stats">
              <div className="mini-stat">
                <span>SVM</span>
                <strong>{latestImu ? `${fmtMetric(latestImu.svm, 3)} g` : "--"}</strong>
              </div>
              <div className="mini-stat">
                <span>ax / ay / az</span>
                <strong>
                  {latestImu
                    ? `${fmtMetric(latestImu.ax, 2)} / ${fmtMetric(latestImu.ay, 2)} / ${fmtMetric(latestImu.az, 2)}`
                    : "--"}
                </strong>
              </div>
              <div className="mini-stat">
                <span>gx / gy / gz</span>
                <strong>
                  {latestImu
                    ? `${fmtMetric(latestImu.gx, 1)} / ${fmtMetric(latestImu.gy, 1)} / ${fmtMetric(latestImu.gz, 1)}`
                    : "--"}
                </strong>
              </div>
              <div className="mini-stat">
                <span>Motion rate</span>
                <strong>{fmtMetric(liveSensor.imuSampleRate, 1)} Hz</strong>
              </div>
            </div>

            <MotionGraph
              series={inputSource === "live" ? motionSeries : []}
              sampleRate={liveSensor.imuSampleRate || DEFAULT_IMU_SAMPLE_RATE}
            />
          </div>

          <div className="event-panel detail-card">
            <div className="event-panel-head">
              <div>
                <p className="eyebrow">Fall event feed</p>
                <h2>Recent events</h2>
              </div>
              <div className="graph-meta">{eventFeed.length} shown</div>
            </div>

            {inputSource !== "live" ? (
              <p className="empty-copy">Switch to live sensor mode to see free-fall and impact events.</p>
            ) : !liveSensor.connected ? (
              <p className="empty-copy">Connect the combined ESP stream to populate the live event feed.</p>
            ) : eventFeed.length === 0 ? (
              <p className="empty-copy">No events yet. The motion stream is live and waiting for a fall sequence.</p>
            ) : (
              <div className="event-list">
                {eventFeed.map((event) => (
                  <div
                    key={event.seq}
                    className={`event-item tone-${event.type === "impact" ? "danger" : event.type === "freefall" ? "alert" : "calm"}`}
                  >
                    <div className="event-item-head">
                      <strong>
                        #{event.seq}{" "}
                        {event.type === "impact"
                          ? "Impact"
                          : event.type === "freefall"
                            ? "Free-fall"
                            : "Status"}
                      </strong>
                      <span>{formatEventTime(event.wallTime)}</span>
                    </div>
                    <p>
                      {event.type === "impact"
                        ? `Peak ${fmtMetric(event.peakSvm, 3)} g after ${event.durationMs} ms.`
                        : event.type === "freefall"
                          ? `Candidate at ${fmtMetric(event.svm, 3)} g.`
                          : event.message || event.raw || "Sensor event received."}
                    </p>
                  </div>
                ))}
              </div>
            )}

            {inputSource === "live" && liveSensor.logFile ? (
              <div className="log-path-block">
                <span className="stat-label">Event log</span>
                <code>{liveSensor.logFile}</code>
              </div>
            ) : null}
          </div>
        </section>
      </main>
    </div>
  );
}
