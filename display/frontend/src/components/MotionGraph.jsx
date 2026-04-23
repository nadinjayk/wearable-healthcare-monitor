const WIDTH = 920;
const HEIGHT = 280;
const PADDING = 22;

function clampRange(series) {
  if (!series.length) {
    return { min: 0, max: 3.5 };
  }

  const svms = series.map((sample) => sample.svm);
  return {
    min: 0,
    max: Math.max(3.5, ...svms),
  };
}

function yForValue(value, min, max) {
  const range = Math.max(0.001, max - min);
  const normalized = (value - min) / range;
  return HEIGHT - PADDING - normalized * (HEIGHT - PADDING * 2);
}

function buildPath(series, min, max) {
  if (!series.length) {
    return "";
  }

  return series
    .map((sample, index) => {
      const x = PADDING + (index / Math.max(1, series.length - 1)) * (WIDTH - PADDING * 2);
      const y = yForValue(sample.svm, min, max);
      return `${index === 0 ? "M" : "L"} ${x.toFixed(2)} ${y.toFixed(2)}`;
    })
    .join(" ");
}

export default function MotionGraph({ series, sampleRate }) {
  const { min, max } = clampRange(series);
  const path = buildPath(series, min, max);
  const secondsShown = sampleRate > 0 ? (series.length / sampleRate).toFixed(1) : "0.0";

  return (
    <div className="graph-shell motion-graph-shell">
      <div className="graph-header">
        <div>
          <p className="eyebrow">Motion monitor</p>
          <h2>Fall-detection SVM</h2>
        </div>
        <div className="graph-meta">{secondsShown}s rolling window</div>
      </div>

      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="signal-graph" role="img" aria-label="Motion SVM graph">
        <defs>
          <linearGradient id="motionGradient" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#67e8f9" />
            <stop offset="60%" stopColor="#f59e0b" />
            <stop offset="100%" stopColor="#fb7185" />
          </linearGradient>
        </defs>

        {[0.2, 0.4, 0.6, 0.8].map((ratio) => (
          <line
            key={ratio}
            x1={PADDING}
            x2={WIDTH - PADDING}
            y1={PADDING + (HEIGHT - PADDING * 2) * ratio}
            y2={PADDING + (HEIGHT - PADDING * 2) * ratio}
            className="graph-grid"
          />
        ))}

        <line
          x1={PADDING}
          x2={WIDTH - PADDING}
          y1={yForValue(1.0, min, max)}
          y2={yForValue(1.0, min, max)}
          className="motion-baseline"
        />

        <line
          x1={PADDING}
          x2={WIDTH - PADDING}
          y1={yForValue(0.5, min, max)}
          y2={yForValue(0.5, min, max)}
          className="motion-threshold motion-threshold-amber"
        />

        <line
          x1={PADDING}
          x2={WIDTH - PADDING}
          y1={yForValue(2.5, min, max)}
          y2={yForValue(2.5, min, max)}
          className="motion-threshold motion-threshold-rose"
        />

        {path ? (
          <path
            d={path}
            fill="none"
            stroke="url(#motionGradient)"
            strokeWidth="4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : (
          <text x="50%" y="50%" textAnchor="middle" className="graph-empty-label">
            Waiting for motion samples
          </text>
        )}
      </svg>
    </div>
  );
}
