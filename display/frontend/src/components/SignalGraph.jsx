const WIDTH = 920;
const HEIGHT = 340;
const PADDING = 22;

function buildPath(values) {
  if (!values.length) {
    return "";
  }

  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = Math.max(0.001, max - min);

  return values
    .map((value, index) => {
      const x = PADDING + (index / Math.max(1, values.length - 1)) * (WIDTH - PADDING * 2);
      const normalized = (value - min) / range;
      const y = HEIGHT - PADDING - normalized * (HEIGHT - PADDING * 2);
      return `${index === 0 ? "M" : "L"} ${x.toFixed(2)} ${y.toFixed(2)}`;
    })
    .join(" ");
}

export default function SignalGraph({ values, modeLabel, sampleRate }) {
  const path = buildPath(values);
  const secondsShown = (values.length / sampleRate).toFixed(1);

  return (
    <div className="graph-shell">
      <div className="graph-header">
        <div>
          <p className="eyebrow">Live waveform</p>
          <h2>{modeLabel}</h2>
        </div>
        <div className="graph-meta">{secondsShown}s rolling window</div>
      </div>

      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="signal-graph" role="img" aria-label="Dynamic PPG graph">
        <defs>
          <linearGradient id="lineGradient" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#67e8f9" />
            <stop offset="55%" stopColor="#2dd4bf" />
            <stop offset="100%" stopColor="#f59e0b" />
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
          y1={HEIGHT - PADDING}
          y2={HEIGHT - PADDING}
          className="graph-baseline"
        />

        {path ? (
          <path
            d={path}
            fill="none"
            stroke="url(#lineGradient)"
            strokeWidth="4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : null}
      </svg>
    </div>
  );
}
