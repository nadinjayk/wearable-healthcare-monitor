const BASELINE_HEART_RATE = 72;
const BLOCK_SECONDS = 12;

const MODE_CONFIG = {
  regular: {
    label: "Regular rhythm",
    summary: "Interval profile tuned toward calm WESAD-like baseline and meditation windows.",
    stressHint: "Should stay mostly non-stressed with steady PP timing and low ectopic activity.",
  },
  physical: {
    label: "Physical exertion",
    summary: "High-rate interval stream with smoother exertion-style timing than psychological stress.",
    stressHint: "Raised BPM is intentional, but the interval pattern is kept smoother than mental stress.",
  },
  psychological: {
    label: "Psychological stress",
    summary: "Interval profile tuned toward the faster, more variable WESAD stress windows.",
    stressHint: "Designed to look mentally stressed in the same PP-feature space used by the model.",
  },
  arrhythmia: {
    label: "VEB / arrhythmia",
    summary: "Uses MIT-BIH-like short-coupling and compensatory-pause timing instead of visual-only irregularity.",
    stressHint: "The rhythm model should see premature beats and recovery pauses, not just noisier waveform shape.",
  },
};

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function lerp(start, end, amount) {
  return start + (end - start) * amount;
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function gaussianRandom() {
  let u = 0;
  let v = 0;

  while (u === 0) {
    u = Math.random();
  }
  while (v === 0) {
    v = Math.random();
  }

  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function normalize(signal) {
  if (!signal.length) {
    return signal;
  }

  let min = Infinity;
  let max = -Infinity;

  for (const value of signal) {
    if (value < min) {
      min = value;
    }
    if (value > max) {
      max = value;
    }
  }

  const range = Math.max(0.0001, max - min);
  return signal.map((value) => (value - min) / range);
}

function heartRateToInterval(heartRate) {
  return 60000 / Math.max(1, heartRate);
}

function intervalToHeartRate(intervalMs) {
  return 60000 / Math.max(1, intervalMs);
}

function createPulse(intervalMs, sampleRate, beatType = "normal", amplitude = 1) {
  const samples = Math.max(18, Math.round((intervalMs / 1000) * sampleRate));
  const values = [];

  const mainCenterMs = beatType === "veb" ? 140 : 165;
  const mainWidthMs = beatType === "veb" ? 52 : 42;
  const mainGain = beatType === "veb" ? 0.74 * amplitude : 1.0 * amplitude;
  const notchCenterMs = beatType === "veb" ? 285 : 335;
  const notchWidthMs = beatType === "veb" ? 42 : 28;
  const notchGain = beatType === "veb" ? 0.08 * amplitude : 0.26 * amplitude;
  const tailGain = beatType === "veb" ? 0.04 : 0.07;

  for (let index = 0; index < samples; index += 1) {
    const timeMs = (index / sampleRate) * 1000;
    const systolic =
      mainGain
      * Math.exp(-((timeMs - mainCenterMs) ** 2) / (2 * (mainWidthMs ** 2)));
    const dicrotic =
      notchGain
      * Math.exp(-((timeMs - notchCenterMs) ** 2) / (2 * (notchWidthMs ** 2)));
    const decay = tailGain * Math.exp(-(timeMs / 1000) * 3.8);
    const microMotion = 0.015 * Math.sin(2 * Math.PI * ((timeMs / 1000) + 0.15));
    values.push(0.06 + decay + systolic + dicrotic + microMotion);
  }

  return values;
}

function addArtifacts(signal, sampleRate, controls, mode, sampleCursor) {
  const noiseFactor = controls.noise / 40;
  const whiteNoise = 0.006 + noiseFactor * 0.045;
  const baselineDrift = 0.02 + noiseFactor * 0.02;
  const motionArtifact =
    mode === "physical" ? 0.006 + noiseFactor * 0.02 : 0.002 + noiseFactor * 0.008;

  return signal.map((value, index) => {
    const t = (sampleCursor + index) / sampleRate;
    const drift =
      baselineDrift * Math.sin(2 * Math.PI * 0.18 * t + 0.4)
      + 0.01 * Math.sin(2 * Math.PI * 0.04 * t);
    const motion = motionArtifact * Math.sin(2 * Math.PI * 1.2 * t + 0.6);
    const noise = gaussianRandom() * whiteNoise;
    return value + drift + motion + noise;
  });
}

function buildModeSettings(mode, controls) {
  const intensityFactor = controls.intensity / 100;
  const arrhythmiaFactor = controls.arrhythmiaBias / 100;

  if (mode === "physical") {
    const targetHeartRate = clamp(
      Math.max(controls.baseRate + 8, 80) + controls.intensity * 0.24,
      80,
      148,
    );

    return {
      sourceLabel: "exercise-like smooth PP intervals",
      targetHeartRate,
      targetIntervalMs: heartRateToInterval(targetHeartRate),
      minIntervalMs: 400,
      maxIntervalMs: 1100,
      driftMs: 16 + intensityFactor * 10,
      secondaryDriftMs: 10 + intensityFactor * 6,
      secondaryMultiplier: 1.65,
      jitterMs: 10 + intensityFactor * 8 + controls.noise * 0.12,
      burstChance: 0.02,
      burstMs: 10 + intensityFactor * 12,
      pull: 0.52,
      phaseAdvance: 0.28,
      intervalBiasMs: 0,
    };
  }

  if (mode === "psychological") {
    const targetHeartRate = clamp(
      controls.baseRate + 10 + controls.intensity * 0.22,
      76,
      150,
    );

    return {
      sourceLabel: "WESAD stress-like PP intervals",
      targetHeartRate,
      targetIntervalMs: heartRateToInterval(targetHeartRate),
      minIntervalMs: 360,
      maxIntervalMs: 1080,
      driftMs: 92 + intensityFactor * 28,
      secondaryDriftMs: 62 + intensityFactor * 24,
      secondaryMultiplier: 2.35,
      jitterMs: 42 + intensityFactor * 20 + controls.noise * 0.2,
      burstChance: 0.16 + arrhythmiaFactor * 0.1,
      burstMs: 62 + intensityFactor * 34 + controls.arrhythmiaBias * 0.36,
      pull: 0.18,
      phaseAdvance: 0.34,
      intervalBiasMs: -26 - intensityFactor * 12,
    };
  }

  if (mode === "arrhythmia") {
    const targetHeartRate = clamp(
      controls.baseRate + (controls.intensity - 50) * 0.12,
      58,
      122,
    );

    return {
      sourceLabel: "MIT-BIH VEB coupling and compensatory pause",
      targetHeartRate,
      targetIntervalMs: heartRateToInterval(targetHeartRate),
      minIntervalMs: 430,
      maxIntervalMs: 1220,
      driftMs: 22 + intensityFactor * 14,
      secondaryDriftMs: 16 + intensityFactor * 10,
      secondaryMultiplier: 1.9,
      jitterMs: 14 + intensityFactor * 12,
      burstChance: 0.03,
      burstMs: 16 + intensityFactor * 18,
      pull: 0.36,
      phaseAdvance: 0.26,
      intervalBiasMs: 0,
      vebProbability: clamp(0.24 + arrhythmiaFactor * 0.52 + intensityFactor * 0.08, 0.2, 0.78),
      clusterChance: clamp(0.26 + arrhythmiaFactor * 0.34, 0.24, 0.62),
      vebShortRatio: 0.7,
      vebLongRatio: 1.32,
    };
  }

  const targetHeartRate = clamp(
    controls.baseRate + (controls.intensity - 50) * 0.08,
    52,
    98,
  );

  return {
    sourceLabel: "WESAD baseline and meditation-like intervals",
    targetHeartRate,
    targetIntervalMs: heartRateToInterval(targetHeartRate),
    minIntervalMs: 520,
    maxIntervalMs: 1250,
    driftMs: 54 + intensityFactor * 18,
    secondaryDriftMs: 24 + intensityFactor * 14,
    secondaryMultiplier: 1.55,
    jitterMs: 22 + intensityFactor * 16 + controls.noise * 0.16,
    burstChance: 0.06,
    burstMs: 28 + intensityFactor * 20,
    pull: 0.28,
    phaseAdvance: 0.22,
    intervalBiasMs: 0,
  };
}

function evolveInterval(simulator, settings) {
  simulator.phase += settings.phaseAdvance;

  const driftTarget =
    settings.targetIntervalMs
    + (settings.intervalBiasMs ?? 0)
    + Math.sin(simulator.phase) * settings.driftMs
    + Math.sin(simulator.phase * (settings.secondaryMultiplier ?? 1.5) + 0.75)
      * (settings.secondaryDriftMs ?? 0);
  const burst =
    Math.random() < settings.burstChance ? gaussianRandom() * settings.burstMs : 0;
  const jitter = gaussianRandom() * settings.jitterMs;

  const nextInterval = clamp(
    simulator.lastIntervalMs
      + (driftTarget - simulator.lastIntervalMs) * settings.pull
      + jitter
      + burst,
    settings.minIntervalMs,
    settings.maxIntervalMs,
  );

  simulator.lastIntervalMs = nextInterval;
  return nextInterval;
}

function generateStandardIntervals(simulator, settings, durationSeconds) {
  const durationMs = durationSeconds * 1000;
  let elapsedMs = 0;
  const intervals = [];

  while (elapsedMs < durationMs) {
    const intervalMs = evolveInterval(simulator, settings);
    intervals.push({
      beatType: "normal",
      intervalMs,
    });
    elapsedMs += intervalMs;
  }

  return intervals;
}

function generateArrhythmiaIntervals(simulator, settings, durationSeconds) {
  const durationMs = durationSeconds * 1000;
  let elapsedMs = 0;
  const intervals = [];

  while (elapsedMs < durationMs) {
    const shouldStartCluster =
      simulator.arrhythmiaClusterRemaining === 0
      && simulator.arrhythmiaCooldown === 0
      && Math.random() < settings.vebProbability;

    if (shouldStartCluster) {
      simulator.arrhythmiaClusterRemaining =
        Math.random() < settings.clusterChance ? randomInt(3, 4) : 2;
    }

    if (simulator.arrhythmiaClusterRemaining > 0 && simulator.arrhythmiaCooldown === 0) {
      const shortInterval = clamp(
        settings.targetIntervalMs * (settings.vebShortRatio + gaussianRandom() * 0.05),
        340,
        settings.targetIntervalMs * 0.94,
      );
      intervals.push({
        beatType: "veb",
        intervalMs: shortInterval,
      });
      elapsedMs += shortInterval;

      if (elapsedMs >= durationMs) {
        break;
      }

      const longInterval = clamp(
        settings.targetIntervalMs * (settings.vebLongRatio + gaussianRandom() * 0.08),
        settings.targetIntervalMs * 0.95,
        1450,
      );
      intervals.push({
        beatType: "normal",
        intervalMs: longInterval,
      });
      elapsedMs += longInterval;

      simulator.lastIntervalMs = longInterval;
      simulator.arrhythmiaClusterRemaining -= 1;
      simulator.arrhythmiaCooldown = randomInt(0, 1);
      continue;
    }

    if (simulator.arrhythmiaCooldown > 0) {
      simulator.arrhythmiaCooldown -= 1;
    }

    const intervalMs = evolveInterval(simulator, settings);
    intervals.push({
      beatType: "normal",
      intervalMs,
    });
    elapsedMs += intervalMs;
  }

  return intervals;
}

function renderIntervals(simulator, intervals, controls, mode, sourceLabel) {
  const signal = [];

  for (const interval of intervals) {
    const amplitude =
      1
      + Math.sin((simulator.beatCount + 1) * 0.45) * (mode === "psychological" ? 0.04 : 0.02);
    signal.push(
      ...createPulse(interval.intervalMs, simulator.sampleRate, interval.beatType, amplitude),
    );
    simulator.beatCount += 1;
  }

  const noisySignal = addArtifacts(signal, simulator.sampleRate, controls, mode, simulator.sampleCursor);
  simulator.sampleCursor += signal.length;

  const recentIntervals = intervals.slice(-6).map((entry) => entry.intervalMs);
  const averageInterval =
    recentIntervals.reduce((total, value) => total + value, 0) / Math.max(1, recentIntervals.length);

  return {
    signal: normalize(noisySignal),
    heartRate: intervalToHeartRate(averageInterval),
    activeScenario: sourceLabel,
  };
}

function generateScenarioBlock(simulator, mode, controls, durationSeconds = BLOCK_SECONDS) {
  const settings = buildModeSettings(mode, controls);
  if (simulator.beatCount === 0 && simulator.pendingSamples.length === 0) {
    simulator.lastIntervalMs = settings.targetIntervalMs;
  }
  const intervals =
    mode === "arrhythmia"
      ? generateArrhythmiaIntervals(simulator, settings, durationSeconds)
      : generateStandardIntervals(simulator, settings, durationSeconds);

  return renderIntervals(simulator, intervals, controls, mode, settings.sourceLabel);
}

export function modeOptions() {
  return Object.entries(MODE_CONFIG).map(([value, entry]) => ({
    value,
    label: entry.label,
    summary: entry.summary,
    stressHint: entry.stressHint,
  }));
}

export function createSimulator(sampleRate = 100) {
  return {
    sampleRate,
    beatCount: 0,
    pendingSamples: [],
    currentHeartRate: BASELINE_HEART_RATE,
    currentScenario: "WESAD baseline and meditation-like intervals",
    lastIntervalMs: heartRateToInterval(BASELINE_HEART_RATE),
    phase: Math.random() * Math.PI * 2,
    sampleCursor: 0,
    arrhythmiaClusterRemaining: 0,
    arrhythmiaCooldown: 0,
  };
}

export function resetSimulator(simulator) {
  simulator.beatCount = 0;
  simulator.pendingSamples = [];
  simulator.currentHeartRate = BASELINE_HEART_RATE;
  simulator.currentScenario = "WESAD baseline and meditation-like intervals";
  simulator.lastIntervalMs = heartRateToInterval(BASELINE_HEART_RATE);
  simulator.phase = Math.random() * Math.PI * 2;
  simulator.sampleCursor = 0;
  simulator.arrhythmiaClusterRemaining = 0;
  simulator.arrhythmiaCooldown = 0;
}

export function nextChunk(simulator, mode, controls, sampleCount) {
  while (simulator.pendingSamples.length < sampleCount) {
    const scenario = generateScenarioBlock(simulator, mode, controls);
    simulator.pendingSamples.push(...scenario.signal);
    simulator.currentHeartRate = scenario.heartRate;
    simulator.currentScenario = scenario.activeScenario;
  }

  const values = simulator.pendingSamples.splice(0, sampleCount);
  const profile = MODE_CONFIG[mode];

  return {
    values,
    heartRate: simulator.currentHeartRate,
    modeLabel: profile.label,
    summary: `${profile.summary} Active source: ${simulator.currentScenario}.`,
    stressHint: profile.stressHint,
  };
}
