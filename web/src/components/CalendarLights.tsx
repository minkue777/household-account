const bulbs = [[16, 14], [38, 19], [60, 18], [82, 11], [103, 18], [125, 19], [147, 16]];

export default function CalendarLights() {
  return (
    <svg className="winter-lights" aria-hidden="true" viewBox="0 0 360 38" preserveAspectRatio="none">
      <defs>
        <radialGradient id="bulb-glow">
          <stop stopColor="#fff" />
          <stop offset=".24" stopColor="#fff3a7" />
          <stop offset=".52" stopColor="#ffce5a" stopOpacity=".67" />
          <stop offset="1" stopColor="#ffc02e" stopOpacity="0" />
        </radialGradient>
      </defs>
      {[false, true].map(mirror => (
        <g key={String(mirror)} transform={mirror ? 'translate(360 0) scale(-1 1)' : undefined}>
          <path d="M9 10Q44 29 82 11Q124 29 166 9" fill="none" stroke="#e5bc73" strokeWidth=".85" />
          {bulbs.map(([x, y], index) => (
            <g key={x} transform={`translate(${x} ${y})`}>
              <path d="M-1 0V3H1V0Z" fill="#9e652c" />
              <ellipse cy="5" rx="2" ry="2.75" fill="#f5ba55" />
              <g className="winter-glow" style={{ animationDelay: `-${index * 640 + (mirror ? 1650 : 0)}ms` }}>
                <circle cy="5" r="12" fill="url(#bulb-glow)" />
                <ellipse cy="5" rx="2.1" ry="2.85" fill="#fffefa" />
              </g>
            </g>
          ))}
        </g>
      ))}
    </svg>
  );
}
