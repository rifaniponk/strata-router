import React from 'react';

export function SpeedTimelineChart({ speedSeries = [], recentRequests = [] }) {
  const width = 620;
  const height = 185;
  const pad = { top: 16, right: 14, bottom: 26, left: 42 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;

  // Use recent completed requests with decodeTps if live speedSeries is all zero
  const hasLiveSignal = speedSeries.some((p) => p.totalTps > 0);
  const reqPoints = [...recentRequests]
    .filter((r) => r.decodeTps && r.decodeTps > 0)
    .slice(0, 30)
    .reverse();

  if (!hasLiveSignal && reqPoints.length > 0) {
    const maxY = Math.max(120, ...reqPoints.map((r) => r.decodeTps)) * 1.15;
    const barW = Math.max(8, Math.min(26, innerW / Math.max(reqPoints.length, 1) - 4));
    const step = innerW / Math.max(reqPoints.length, 1);

    return (
      <div>
        <svg viewBox={`0 0 ${width} ${height}`} style={{ width: '100%', height: 185, display: 'block' }}>
          {[0, 0.25, 0.5, 0.75, 1].map((f) => {
            const y = pad.top + innerH * (1 - f);
            const val = Math.round(maxY * f);
            return (
              <g key={f}>
                <line
                  x1={pad.left}
                  x2={width - pad.right}
                  y1={y}
                  y2={y}
                  stroke="rgba(148,163,184,0.12)"
                  strokeDasharray={f === 0 ? undefined : '3 3'}
                />
                <text x={pad.left - 8} y={y + 4} textAnchor="end" fill="#64748b" fontSize="10" fontFamily="monospace">
                  {val}
                </text>
              </g>
            );
          })}
          {reqPoints.map((r, i) => {
            const h = Math.max(3, (r.decodeTps / maxY) * innerH);
            const x = pad.left + i * step + (step - barW) / 2;
            const y = pad.top + innerH - h;
            const color = r.workerId === 'gpu1' ? '#34d399' : '#38bdf8';
            return (
              <g key={r.id || i}>
                <rect x={x} y={y} width={barW} height={h} rx="3" fill={color} opacity="0.88">
                  <title>{`${r.workerId.toUpperCase()} · ${r.decodeTps} tok/s · TTFT ${r.ttftMs ?? '-'}ms`}</title>
                </rect>
              </g>
            );
          })}
          <text x={pad.left} y={height - 6} fill="#64748b" fontSize="10">
            Recent {reqPoints.length} requests · Decode Speed (tok/s)
          </text>
        </svg>
      </div>
    );
  }

  const pts = speedSeries.length >= 2 ? speedSeries : [
    { ts: Date.now() - 10000, gpu0Tps: 0, gpu1Tps: 0, totalTps: 0 },
    { ts: Date.now(), gpu0Tps: 0, gpu1Tps: 0, totalTps: 0 },
  ];
  const maxY = Math.max(150, ...pts.map((p) => Math.max(p.totalTps, p.gpu0Tps, p.gpu1Tps))) * 1.15;

  const toX = (i) => pad.left + (i / Math.max(1, pts.length - 1)) * innerW;
  const toY = (v) => pad.top + innerH - (Math.min(v, maxY) / maxY) * innerH;

  const buildPath = (key) =>
    pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${toX(i).toFixed(1)} ${toY(p[key] || 0).toFixed(1)}`).join(' ');

  const buildArea = (key) => {
    const line = buildPath(key);
    return `${line} L ${toX(pts.length - 1).toFixed(1)} ${(pad.top + innerH).toFixed(1)} L ${pad.left} ${(pad.top + innerH).toFixed(1)} Z`;
  };

  return (
    <svg viewBox={`0 0 ${width} ${height}`} style={{ width: '100%', height: 185, display: 'block' }}>
      <defs>
        <linearGradient id="g0Area" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#38bdf8" stopOpacity="0.28" />
          <stop offset="100%" stopColor="#38bdf8" stopOpacity="0.01" />
        </linearGradient>
        <linearGradient id="g1Area" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#34d399" stopOpacity="0.25" />
          <stop offset="100%" stopColor="#34d399" stopOpacity="0.01" />
        </linearGradient>
      </defs>
      {[0, 0.25, 0.5, 0.75, 1].map((f) => {
        const y = pad.top + innerH * (1 - f);
        const val = Math.round(maxY * f);
        return (
          <g key={f}>
            <line
              x1={pad.left}
              x2={width - pad.right}
              y1={y}
              y2={y}
              stroke="rgba(148,163,184,0.12)"
              strokeDasharray={f === 0 ? undefined : '3 3'}
            />
            <text x={pad.left - 8} y={y + 4} textAnchor="end" fill="#64748b" fontSize="10" fontFamily="monospace">
              {val}
            </text>
          </g>
        );
      })}
      <path d={buildArea('gpu0Tps')} fill="url(#g0Area)" />
      <path d={buildArea('gpu1Tps')} fill="url(#g1Area)" />
      <path d={buildPath('totalTps')} fill="none" stroke="#818cf8" strokeWidth="1.6" strokeDasharray="4 3" />
      <path d={buildPath('gpu0Tps')} fill="none" stroke="#38bdf8" strokeWidth="2.2" />
      <path d={buildPath('gpu1Tps')} fill="none" stroke="#34d399" strokeWidth="2.2" />
      <text x={pad.left} y={height - 6} fill="#64748b" fontSize="10">
        Live Aggregate Decode Throughput (tok/s · 1.5s sampling)
      </text>
    </svg>
  );
}
