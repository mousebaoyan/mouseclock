// A white mouse peeking over a clock at eleven: the hour of the Rat (子时) starts at 11 pm and
// takes in midnight, when deadlines mostly fall. Drawn for the header's 24px; public/favicon.svg
// is the same mark with less detail for 16px.
export function LogoMark({ className }: { className?: string }) {
  const fur = "fill-[#fffdfb] stroke-[#b5562f] dark:fill-[#f8ece7] dark:stroke-[#ffb59a]";
  const ink = "fill-[#3b2a23] dark:fill-[#f1dfd9]";
  return (
    <svg viewBox="-0.5 -0.5 47 47" className={className} aria-hidden="true">
      {/* Under the dial, which hides where it starts. */}
      <path
        className="fill-none stroke-[#ec8a72] dark:stroke-[#e07a62]"
        d="M33.7 37.8C38.3 41.2 43.9 40.2 43.2 36.4C42.6 33.8 39.6 34 40 36.2"
        strokeWidth={1.6}
        strokeLinecap="round"
      />
      <g className={fur} strokeWidth={1.7}>
        <ellipse cx="15.34" cy="4.69" rx="3.87" ry="3.7" transform="rotate(-16 15.34 4.69)" />
        <ellipse cx="27.66" cy="4.69" rx="3.87" ry="3.7" transform="rotate(16 27.66 4.69)" />
      </g>
      <g className="fill-[#f6b48c] dark:fill-[#f4a88a]">
        <ellipse cx="15.78" cy="5.13" rx="2.2" ry="2.02" transform="rotate(-16 15.78 5.13)" />
        <ellipse cx="27.22" cy="5.13" rx="2.2" ry="2.02" transform="rotate(16 27.22 5.13)" />
      </g>
      <path
        className={fur}
        d="M21.5 3.02C26.43 3.02 28.8 6.1 28.8 9.71C28.8 13.14 25.55 15.08 21.5 15.08C17.45 15.08 14.2 13.14 14.2 9.71C14.2 6.1 16.57 3.02 21.5 3.02Z"
        strokeWidth={1.7}
      />
      <g className="fill-[#2a1610]">
        <circle cx="18.68" cy="8.12" r="1.32" />
        <circle cx="24.32" cy="8.12" r="1.32" />
      </g>
      <g className="fill-[#fffdfb] dark:fill-[#f8ece7]">
        <circle cx="19.19" cy="7.62" r="0.5" />
        <circle cx="24.82" cy="7.62" r="0.5" />
      </g>
      <path
        className="fill-[#ec8a72] dark:fill-[#e07a62]"
        d="M20.58 9.18Q21.5 8.74 22.42 9.18Q22.2 10.06 21.5 10.15Q20.8 10.06 20.58 9.18Z"
      />
      <circle
        cx="21.5"
        cy="28.4"
        r="15.8"
        className="fill-[#fff8f2] stroke-[#b5562f] dark:fill-[#2b201c] dark:stroke-[#ffb59a]"
        strokeWidth={3.4}
      />
      <path
        className="fill-none stroke-[#3b2a23] dark:stroke-[#f1dfd9]"
        d="M32.2 28.4H34.4M21.5 39.1V41.3M10.8 28.4H8.6"
        strokeWidth={2.4}
        strokeLinecap="round"
      />
      <g className={fur} strokeWidth={1.5}>
        <ellipse cx="17.19" cy="12.79" rx="2.2" ry="1.76" />
        <ellipse cx="25.81" cy="12.79" rx="2.2" ry="1.76" />
      </g>
      {/* Both hands drawn at twelve; the hour hand turns back to eleven. */}
      <path
        className={ink}
        d="M20.36 28.4L20.9 17.6A0.6 0.6 0 0 1 22.1 17.6L22.64 28.4A1.14 1.14 0 0 1 20.36 28.4Z"
      />
      <path
        className={ink}
        d="M19.94 28.4L20.54 21.2A0.96 0.96 0 0 1 22.46 21.2L23.06 28.4A1.56 1.56 0 0 1 19.94 28.4Z"
        transform="rotate(-30 21.5 28.4)"
      />
      <circle cx="21.5" cy="28.4" r="2.4" className="fill-[#b5562f] dark:fill-[#ffb59a]" />
    </svg>
  );
}
