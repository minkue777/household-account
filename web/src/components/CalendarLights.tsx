const bulbs = [[21, 14], [49, 19], [77, 13], [109, 17], [138, 19], [164, 15]];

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
          <path d="M9 10Q44 29 82 11Q132 28 180 10" fill="none" stroke="#d4b783" strokeWidth="1" />
          {bulbs.map(([x, y], index) => (
            <g key={x} transform={`translate(${x} ${y})`}>
              <path d="M-1 0V3H1V0Z" fill="#9e652c" />
              <ellipse cy="5" rx="1.6" ry="3" fill="#f5ba55" />
              <g className="winter-glow" style={{ animationDelay: `-${index * 640 + (mirror ? 1650 : 0)}ms` }}>
                <ellipse cy="5" rx="6" ry="9" fill="url(#bulb-glow)" />
                <ellipse cy="5" rx="1.6" ry="3" fill="#fffefa" />
              </g>
            </g>
          ))}
        </g>
      ))}
      <path fill="#cb3935" d="M180 10C168 0 168 4 169 17Q170 21 180 14Q190 21 191 17C192 4 192 0 180 10Z" />
      <circle cx="180" cy="12" r="3.5" fill="#e75b4e" />
    </svg>
  );
}
