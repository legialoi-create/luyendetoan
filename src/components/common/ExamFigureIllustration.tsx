interface ExamFigureIllustrationProps {
  figureRef: string;
}

export function ExamFigureIllustration({ figureRef }: ExamFigureIllustrationProps) {
  const normalized = figureRef.trim().toLowerCase();

  if (normalized === 'hình 1') {
    return (
      <figure className="my-2 inline-flex flex-col items-center rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-3">
        <svg viewBox="0 0 220 155" className="w-48 h-36" role="img" aria-label="Hình 1: Tam giác PQR vuông tại P">
          {/* Right triangle PQR at P */}
          <polygon points="42,24 42,126 184,126" fill="#eff6ff" stroke="#1e3a8a" strokeWidth="2.2" />
          {/* Right angle mark at P */}
          <polyline points="42,112 56,112 56,126" fill="none" stroke="#1e3a8a" strokeWidth="1.6" />
          {/* Arc at Q */}
          <path d="M 158 126 A 26 26 0 0 1 163 111" fill="none" stroke="#b45309" strokeWidth="1.8" />
          {/* Labels */}
          <text x="26" y="136" fontSize="14" fontStyle="italic" fontWeight="700" fill="#0f172a">P</text>
          <text x="188" y="136" fontSize="14" fontStyle="italic" fontWeight="700" fill="#0f172a">Q</text>
          <text x="36" y="18" fontSize="14" fontStyle="italic" fontWeight="700" fill="#0f172a">R</text>
        </svg>
        <figcaption className="text-xs font-semibold text-slate-600 mt-1">Hình 1</figcaption>
      </figure>
    );
  }

  if (normalized === 'hình 2') {
    return (
      <figure className="my-2 inline-flex flex-col items-center rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-3">
        <svg viewBox="0 0 240 160" className="w-52 h-36" role="img" aria-label="Hình 2: Tam giác ABC vuông tại A">
          <polygon points="46,32 46,126 196,126" fill="#eff6ff" stroke="#1e3a8a" strokeWidth="2.2" />
          <polyline points="46,112 60,112 60,126" fill="none" stroke="#1e3a8a" strokeWidth="1.6" />
          <text x="30" y="136" fontSize="14" fontStyle="italic" fontWeight="700" fill="#0f172a">A</text>
          <text x="200" y="136" fontSize="14" fontStyle="italic" fontWeight="700" fill="#0f172a">B</text>
          <text x="40" y="24" fontSize="14" fontStyle="italic" fontWeight="700" fill="#0f172a">C</text>
          <text x="108" y="144" fontSize="12" fontWeight="600" fill="#1e40af">5 cm</text>
          <text x="10" y="84" fontSize="12" fontWeight="600" fill="#1e40af">12 cm</text>
          <text x="122" y="72" fontSize="12" fontWeight="600" fill="#1e40af">13 cm</text>
        </svg>
        <figcaption className="text-xs font-semibold text-slate-600 mt-1">Hình 2</figcaption>
      </figure>
    );
  }

  if (normalized === 'hình 3') {
    return (
      <figure className="my-2 inline-flex flex-col items-center rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-3">
        <svg viewBox="0 0 220 200" className="w-48 h-44" role="img" aria-label="Hình 3: Đường tròn tâm O, đường kính CD vuông góc EF tại K">
          {/* Circle */}
          <circle cx="110" cy="100" r="74" fill="#f8fafc" stroke="#1e3a8a" strokeWidth="2.2" />
          {/* Diameter CD horizontal */}
          <line x1="36" y1="100" x2="184" y2="100" stroke="#0f172a" strokeWidth="1.8" />
          {/* Chord EF vertical at K (x=148 -> y offset sqrt(74^2 - 38^2) ≈ 63.5) */}
          <line x1="148" y1="36.5" x2="148" y2="163.5" stroke="#1d4ed8" strokeWidth="1.8" />
          {/* Diameter EG */}
          <line x1="148" y1="36.5" x2="72" y2="163.5" stroke="#b45309" strokeWidth="1.6" strokeDasharray="4 3" />
          {/* Right angle at K */}
          <polyline points="148,88 136,88 136,100" fill="none" stroke="#0f172a" strokeWidth="1.5" />
          {/* Points */}
          <circle cx="110" cy="100" r="2.8" fill="#0f172a" />
          <circle cx="148" cy="100" r="2.5" fill="#0f172a" />
          <text x="102" y="92" fontSize="13" fontStyle="italic" fontWeight="700" fill="#0f172a">O</text>
          <text x="20" y="104" fontSize="13" fontStyle="italic" fontWeight="700" fill="#0f172a">C</text>
          <text x="190" y="104" fontSize="13" fontStyle="italic" fontWeight="700" fill="#0f172a">D</text>
          <text x="150" y="29" fontSize="13" fontStyle="italic" fontWeight="700" fill="#1d4ed8">E</text>
          <text x="150" y="180" fontSize="13" fontStyle="italic" fontWeight="700" fill="#1d4ed8">F</text>
          <text x="135" y="114" fontSize="12" fontStyle="italic" fontWeight="700" fill="#0f172a">K</text>
          <text x="58" y="180" fontSize="13" fontStyle="italic" fontWeight="700" fill="#b45309">G</text>
        </svg>
        <figcaption className="text-xs font-semibold text-slate-600 mt-1">Hình 3</figcaption>
      </figure>
    );
  }

  if (normalized === 'hình 4') {
    return (
      <figure className="my-2 inline-flex flex-col items-center rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-3">
        <svg viewBox="0 0 210 190" className="w-44 h-40" role="img" aria-label="Hình 4: Đường tròn tâm O và góc ở tâm MON = 110 độ">
          <circle cx="105" cy="96" r="70" fill="#f8fafc" stroke="#1e3a8a" strokeWidth="2.2" />
          {/* M at -15 deg (right-up), N at +95 deg (down-left) -> 110 deg */}
          <line x1="105" y1="96" x2="173" y2="78" stroke="#0f172a" strokeWidth="1.8" />
          <line x1="105" y1="96" x2="54" y2="144" stroke="#0f172a" strokeWidth="1.8" />
          <path d="M 127 90 A 23 23 0 0 1 89 112" fill="none" stroke="#b45309" strokeWidth="2" />
          <circle cx="105" cy="96" r="2.8" fill="#0f172a" />
          <circle cx="173" cy="78" r="2.5" fill="#1e3a8a" />
          <circle cx="54" cy="144" r="2.5" fill="#1e3a8a" />
          <text x="95" y="85" fontSize="13" fontStyle="italic" fontWeight="700" fill="#0f172a">O</text>
          <text x="178" y="79" fontSize="13" fontStyle="italic" fontWeight="700" fill="#0f172a">M</text>
          <text x="38" y="156" fontSize="13" fontStyle="italic" fontWeight="700" fill="#0f172a">N</text>
          <text x="111" y="124" fontSize="12" fontWeight="700" fill="#b45309">110°</text>
        </svg>
        <figcaption className="text-xs font-semibold text-slate-600 mt-1">Hình 4</figcaption>
      </figure>
    );
  }

  if (normalized === 'hình 5') {
    return (
      <figure className="my-2 inline-flex flex-col items-center rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-3">
        <svg viewBox="0 0 240 165" className="w-52 h-36" role="img" aria-label="Hình 5: Tam giác DEF vuông tại D, DE = 6 cm, góc E = 60 độ">
          <polygon points="48,26 48,130 162,130" fill="#eff6ff" stroke="#1e3a8a" strokeWidth="2.2" />
          <polyline points="48,116 62,116 62,130" fill="none" stroke="#1e3a8a" strokeWidth="1.6" />
          <path d="M 136 130 A 26 26 0 0 1 144 114" fill="none" stroke="#b45309" strokeWidth="1.8" />
          <text x="32" y="140" fontSize="14" fontStyle="italic" fontWeight="700" fill="#0f172a">D</text>
          <text x="167" y="140" fontSize="14" fontStyle="italic" fontWeight="700" fill="#0f172a">E</text>
          <text x="42" y="19" fontSize="14" fontStyle="italic" fontWeight="700" fill="#0f172a">F</text>
          <text x="86" y="148" fontSize="12" fontWeight="600" fill="#1e40af">6 cm</text>
          <text x="115" y="114" fontSize="12" fontWeight="700" fill="#b45309">60°</text>
        </svg>
        <figcaption className="text-xs font-semibold text-slate-600 mt-1">Hình 5</figcaption>
      </figure>
    );
  }

  if (normalized === 'hình 6') {
    return (
      <figure className="my-2 inline-flex flex-col items-center rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-3">
        <svg viewBox="0 0 280 185" className="w-64 h-44" role="img" aria-label="Hình 6: Đo chiều cao cột cờ AB với góc nâng 40 độ">
          {/* Ground line */}
          <line x1="25" y1="152" x2="255" y2="152" stroke="#64748b" strokeWidth="2" />
          {/* Flagpole AB */}
          <line x1="210" y1="26" x2="210" y2="152" stroke="#0f172a" strokeWidth="3" />
          {/* Flag */}
          <polygon points="210,28 242,36 210,46" fill="#dc2626" opacity="0.85" />
          {/* Observer MC */}
          <line x1="65" y1="124" x2="65" y2="152" stroke="#1e3a8a" strokeWidth="2.4" />
          <circle cx="65" cy="118" r="5" fill="#1e3a8a" />
          {/* Horizontal sight line MH */}
          <line x1="65" y1="124" x2="210" y2="124" stroke="#475569" strokeWidth="1.5" strokeDasharray="5 3" />
          {/* Elevation line MA */}
          <line x1="65" y1="124" x2="210" y2="26" stroke="#b45309" strokeWidth="1.9" />
          {/* Angle arc at M */}
          <path d="M 96 124 A 31 31 0 0 0 90 107" fill="none" stroke="#b45309" strokeWidth="1.8" />
          {/* Labels */}
          <text x="195" y="25" fontSize="13" fontStyle="italic" fontWeight="700" fill="#0f172a">A</text>
          <text x="216" y="128" fontSize="13" fontStyle="italic" fontWeight="700" fill="#0f172a">H</text>
          <text x="215" y="166" fontSize="13" fontStyle="italic" fontWeight="700" fill="#0f172a">B</text>
          <text x="59" y="166" fontSize="13" fontStyle="italic" fontWeight="700" fill="#0f172a">C</text>
          <text x="46" y="124" fontSize="13" fontStyle="italic" fontWeight="700" fill="#1e3a8a">M</text>
          <text x="98" y="116" fontSize="12" fontWeight="700" fill="#b45309">40°</text>
          <text x="115" y="167" fontSize="11.5" fontWeight="600" fill="#1e40af">BC = 12 m</text>
          <text x="18" y="142" fontSize="11" fontWeight="600" fill="#1e40af">1,5 m</text>
        </svg>
        <figcaption className="text-xs font-semibold text-slate-600 mt-1">Hình 6</figcaption>
      </figure>
    );
  }

  if (normalized === 'hình 7') {
    return (
      <figure className="my-2 inline-flex flex-col items-center rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-3">
        <svg viewBox="0 0 260 185" className="w-60 h-44" role="img" aria-label="Hình 7: Hai đường tròn tâm O1, O2 đi qua tâm của nhau, phần giao tô đậm">
          <defs>
            <clipPath id="clipCircleO1">
              <circle cx="100" cy="92" r="60" />
            </clipPath>
          </defs>
          {/* Shaded lens intersection */}
          <circle cx="160" cy="92" r="60" fill="#fecdd3" clipPath="url(#clipCircleO1)" />
          {/* Two equal circles passing through each other's center (distance = radius = 60) */}
          <circle cx="100" cy="92" r="60" fill="none" stroke="#1e3a8a" strokeWidth="2.2" />
          <circle cx="160" cy="92" r="60" fill="none" stroke="#1e3a8a" strokeWidth="2.2" />
          {/* Segment O1O2 */}
          <line x1="100" y1="92" x2="160" y2="92" stroke="#0f172a" strokeWidth="1.6" strokeDasharray="3 3" />
          <circle cx="100" cy="92" r="3" fill="#0f172a" />
          <circle cx="160" cy="92" r="3" fill="#0f172a" />
          <text x="80" y="96" fontSize="13" fontStyle="italic" fontWeight="700" fill="#0f172a">O₁</text>
          <text x="166" y="96" fontSize="13" fontStyle="italic" fontWeight="700" fill="#0f172a">O₂</text>
          <text x="115" y="108" fontSize="11.5" fontWeight="700" fill="#be123c">4 m</text>
        </svg>
        <figcaption className="text-xs font-semibold text-slate-600 mt-1">Hình 7</figcaption>
      </figure>
    );
  }

  return null;
}
