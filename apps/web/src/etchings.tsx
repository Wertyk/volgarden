export function Sprig() {
  return (
    <svg
      viewBox="0 0 46 50"
      width="46"
      height="50"
      fill="none"
      stroke="currentColor"
      aria-hidden="true"
    >
      <path d="M22 48 Q18 35 25 15 M21 41Q14 31 5 31M21 36Q30 26 39 27" strokeWidth="1.8" />
      <path d="M21 42Q4 44 2 28Q17 28 21 42ZM22 36Q25 23 43 23Q36 39 22 36Z" fill="#3d5238" />
      <path d="M4 30L21 42M8 30L11 35L6 34M13 32L15 38L9 38M22 36L40 25M27 33L29 28M31 31L36 31" />
      <g transform="translate(24,14)">
        {[0, 60, 120, 180, 240, 300].map((angle) => (
          <path
            key={angle}
            transform={`rotate(${angle})`}
            d="M0 0Q-8 -13 0 -13Q8 -13 0 0Z"
            fill="#e4502a"
          />
        ))}
        <circle r="4.3" fill="#f2b84e" />
      </g>
    </svg>
  );
}
export function Speaker({ mute }: { mute: boolean }) {
  return (
    <svg
      width="20"
      height="18"
      viewBox="0 0 22 18"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      aria-hidden="true"
    >
      <path d="M1 6H5L10 2V16L5 12H1Z" />
      <path d={mute ? "M14 6L20 12M14 12L20 6" : "M14 5Q18 9 14 13M17 2Q24 9 17 16"} />
    </svg>
  );
}
