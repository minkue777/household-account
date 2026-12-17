import Image from 'next/image';

const payments: Record<string, { file: string; width: number; height: number; paper: string }> = {
  네이버페이: { file: 'naverpay.jpg', width: 318, height: 110, paper: '#fff' },
  카카오페이: { file: 'kakaopay.png', width: 241, height: 100, paper: '#ffeb00' },
  토스: { file: 'toss.jpg', width: 409, height: 164, paper: '#fff' },
};

const cards: Record<string, { name?: string; paper: string; ink?: string }> = {
  삼성: { name: '삼성카드', paper: 'linear-gradient(120deg,#233454,#0e1a34)' },
  국민: { name: 'KB국민카드', paper: 'linear-gradient(110deg,#494542,#272620)' },
  농협: { name: 'NH농협카드', paper: 'linear-gradient(120deg,#125577,#178e99)' },
  롯데: { name: '롯데카드', paper: 'linear-gradient(120deg,#fff,#eae8e7)', ink: '#372d30' },
  비씨: { name: 'BC카드', paper: 'linear-gradient(110deg,#a70f32,#e02b40)' },
  현대: { name: '현대카드', paper: 'linear-gradient(112deg,#e4e6ea,#bcc0c5)', ink: '#1c2430' },
  우리: { name: '우리카드', paper: 'linear-gradient(112deg,#015293,#008dce)' },
  신한: { name: '신한카드', paper: 'linear-gradient(115deg,#163997,#3835bb)' },
  하나: { name: '하나카드', paper: 'linear-gradient(120deg,#00665d,#008f7f)' },
  IBK기업카드: { paper: 'linear-gradient(115deg,#00356c,#0068af)' },
  대전사랑카드: { paper: '#fff3ef', ink: '#912335' },
  온누리상품권: { paper: '#fff1d5', ink: '#843e13' },
  경기지역화폐: { paper: '#e6f5ff', ink: '#114674' },
  세종지역화폐: { paper: '#e1f8f2', ink: '#085653' },
};

function CardPattern({ label }: { label: string }) {
  switch (label) {
    case '삼성':
      return <g fill="none" stroke="#a2caff" strokeWidth="0.8" transform="translate(19 0) rotate(-34 125 60)">
        {Array.from({ length: 13 }, (_, i) => (
          <ellipse key={i} cx="139" cy={49 - i * 2} rx={101 - i * 3} ry={22 + i} opacity={0.55 - i * 0.035} />
        ))}
      </g>;
    case '국민':
      return <>
        <path fill="#fabe29" d="M121 -6Q121 47 180 71V-6Z" />
        <path fill="#ffdb66" d="M139 0Q139 41 180 71V0Z" />
        <path fill="none" stroke="#ffd66a" d="M111 0Q115 59 180 76" />
      </>;
    case '농협':
      return <>
        <circle cx="148" cy="23" r="11" fill="#fee282" />
        <path fill="#87d8a1" d="M72 78Q132 8 180 45V82Z" />
        <path fill="#2cb997" d="M46 100Q96 31 181 59V104Z" />
        <path fill="#05536e" d="M0 113Q64 55 180 84V113Z" />
      </>;
    case '롯데':
      return <>
        <path fill="#b80e33" d="M145 0h24l-53 64H92Z" />
        <path fill="#ec3553" d="M92 64h29l59-22V16Z" />
      </>;
    case '비씨':
      return <g fill="none" stroke="#ffafb3" strokeWidth="1.6">
        {Array.from({ length: 10 }, (_, i) => (
          <circle key={i} cx={150 + i * 2} cy="17" r={21 + i * 5} opacity={0.62 - i * 0.05} />
        ))}
      </g>;
    case '현대':
      return <>
        <path fill="#fff" opacity=".5" d="M149 0h31L97 113H66Z" />
        <path fill="#727d8c" opacity=".32" d="M149 0h31l-41 56h-31Z" />
        <path fill="#fff" opacity=".3" d="M139 56h41v57H97Z" />
      </>;
    case '우리':
      return <>
        <path fill="#97eaff" d="M39 81C108 81 114 20 180 22V66L75 83Z" />
        <path fill="#31bee8" d="M0 71C103 107 116 31 180 42V96H0Z" />
        <path fill="#0062ac" d="M0 71C95 109 104 51 180 63V113H0Z" />
      </>;
    case '신한':
      return <g fill="none" stroke="#a5ccff" strokeWidth="1.2">
        {Array.from({ length: 12 }, (_, i) => (
          <path key={i} opacity={0.6 - i * 0.04} d={`M${136 - i * 3} -10Q${91 - i * 2} 50 190 ${59 + i * 3}`} />
        ))}
      </g>;
    case '하나':
      return <>
        <path fill="#64d6b3" d="M96 72Q111 10 171 8Q159 65 96 72" />
        <path fill="#23ae99" d="M96 72Q145 29 188 51Q148 92 96 72" />
        <path fill="none" stroke="#defef9" d="M82 84L153 24" />
      </>;
    case 'IBK기업카드':
      return <>
        <path fill="#008fd3" d="M74 113 148 51 180 61 113 113Z" />
        <path fill="#68d4ee" d="m148 51 32-27v37Z" />
        <path fill="#ed525a" d="m155 45 25-21V11Z" />
      </>;
    case '대전사랑카드':
      return <g stroke="#cf4556" fill="none" transform="translate(13 23) scale(.94 .7)">
        <circle cx="148" cy="9" r="13" fill="#ffbc6b" stroke="none" transform="scale(1 1.34)" />
        <path strokeWidth="4" d="M66 73Q127 -43 180 73" />
        <path strokeWidth="2" d="M97 73Q140 -12 180 73M59 73H180" />
        <path opacity=".6" d="M84 46v27m11-37v37m12-45v45m12-48v48m12-47v47m12-43v43m12-34v34m12-20v20" />
      </g>;
    case '온누리상품권':
      return <g transform="translate(147 77) scale(.77)">
        {['#dc6745','#f7a53e','#ffcb57','#3d9584','#115e73','#dc6745'].map((fill, i) => (
          <path key={fill + i} fill={fill} transform={`rotate(${i * 25 - 75})`} d="M0 0V-61Q14 -67 26 -55Z" />
        ))}
        <circle r="10" fill="#fff1d5" />
      </g>;
    case '경기지역화폐':
      return <>
        <circle fill="#ffb655" cx="144" cy="31" r="14" />
        <path fill="#87c5eb" d="M48 83Q108 6 177 72Z" />
        <path fill="#3181cd" d="M69 80Q124 47 180 43V78Z" />
        <path fill="#b9e3f9" d="M0 85Q82 54 180 76V85Z" />
      </>;
    case '세종지역화폐':
      return <g>
        <circle cx="137" cy="32" r="14" fill="#ff9974" />
        <path fill="#45bfa6" d="M87 73Q125 47 181 69V82H74Z" />
        <path fill="#057b77" d="M45 84Q131 55 180 73V84Z" />
        <path stroke="#0a675f" strokeWidth="4" d="M117 49V71M129 49V71M145 49V71M157 49V71" />
        <path fill="#044c49" d="M97 41Q122 45 137 30Q152 45 177 41L165 51H109Z" />
        <path stroke="#e59b58" strokeWidth="3" d="M111 53H163" />
      </g>;
    default:
      return null;
  }
}

export default function PaymentCardFace({ label, lastFour }: { label: string; lastFour?: string }) {
  const issuer = label === '여민전' ? '세종지역화폐' : label;
  const payment = payments[issuer];
  const card = cards[issuer];

  return (
    <span
      aria-hidden="true"
      className="pointer-events-none relative grid aspect-[180/113] w-full select-none place-items-center overflow-hidden rounded-[inherit] text-left shadow-[inset_0_0_0_1px_#0a193514,0_2px_4px_#0a19350d]"
      style={{ containerType: 'inline-size', background: payment?.paper ?? card?.paper ?? '#374151', color: card?.ink ?? 'white' }}
    >
      {payment ? (
        <Image unoptimized src={`/card-logos/${payment.file}`} width={payment.width} height={payment.height} alt="" draggable={false} className="h-auto w-[68%]" />
      ) : (
        <>
          <svg viewBox="0 0 180 113" className="absolute inset-0 h-full w-full">
            <CardPattern label={issuer} />
            <g transform="translate(14 49)" fill="none" stroke="#816536" strokeWidth=".8">
              <rect width="27" height="21" rx="4" fill="#efd196" />
              <path d="M0 6h8l3-3h5l3 3h8M0 15h8l3 3h5l3-3h8M8 6v9m11-9v9M5 0l6 3m11-3-6 3M5 21l6-3m11 3-6-3" />
            </g>
          </svg>
          <span className="absolute left-[8%] top-[12%] max-w-[86%] truncate text-[clamp(10px,10.5cqi,17px)] font-bold leading-tight tracking-[-0.04em]">
            {card?.name ?? issuer}
          </span>
          {lastFour && (
            <span className="absolute bottom-[10%] right-[8%] font-semibold leading-none tabular-nums tracking-[0.08em] text-[clamp(10px,10.5cqi,19px)]">
              {lastFour}
            </span>
          )}
        </>
      )}
    </span>
  );
}
