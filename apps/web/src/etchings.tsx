import { memo } from "react";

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
      <path d="M21 42Q4 44 2 28Q17 28 21 42ZM22 36Q25 23 43 23Q36 39 22 36Z" fill="#828d55" />
      <path d="M4 30L21 42M8 30L11 35L6 34M13 32L15 38L9 38M22 36L40 25M27 33L29 28M31 31L36 31" />
      <g transform="translate(24,14)">
        {[0, 45, 90, 135, 180, 225, 270, 315].map((angle) => (
          <path
            key={angle}
            transform={`rotate(${angle})`}
            d="M0 0Q-8 -13 0 -13Q8 -13 0 0Z"
            fill="#c94624"
          />
        ))}
        <circle r="4.3" fill="#ecd7a6" />
        <circle r="2" fill="currentColor" />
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
export function SideIcon({ storm }: { storm: boolean }) {
  return (
    <svg
      viewBox="0 0 50 50"
      width="44"
      height="44"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      aria-hidden="true"
    >
      {storm ? (
        <>
          <path d="M18 29H10C-2 28 2 12 13 14C14 2 33 0 35 13C48 9 53 29 39 29H34M25 19L15 36L24 34L21 48L36 26L26 28L30 19Z" />
          <path d="M10 24Q7 19 14 18M18 13Q23 3 31 12M6 38L11 32M9 43L13 38M35 41L41 33M40 43L45 36" />
        </>
      ) : (
        <>
          <circle cx="25" cy="25" r="11" />
          {Array.from({ length: 24 }, (_, i) => i * 15).map((angle) => (
            <path
              key={angle}
              d={angle % 30 ? "M25 11V6" : "M25 11V1"}
              transform={`rotate(${angle} 25 25)`}
            />
          ))}
          <path d="M17 24Q19 33 28 33" />
        </>
      )}
    </svg>
  );
}
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
export const Sky = memo(function Sky({ storm }: { storm: boolean }) {
  return (
    <svg
      className={storm ? "sky tempest" : "sky clear"}
      viewBox="0 0 230 130"
      stroke="currentColor"
      fill="none"
      strokeWidth="1.1"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <defs>
        <pattern
          id={storm ? "raincut" : "suncut"}
          patternUnits="userSpaceOnUse"
          width="3"
          height="3"
          patternTransform="rotate(32)"
        >
          <path d="M0 0V3" strokeWidth="1.4" />
        </pattern>
      </defs>
      {storm ? (
        <g transform="translate(0 1)">
          {range(25).map((i) => (
            <path
              key={i}
              d={`M${35 + i * 6} 69l${-9 - (i % 4) * 3} ${13 + (i % 4) * 4}m-3 5l-4 6`}
              stroke="#224993"
              strokeWidth={i % 3 ? 0.8 : 1.4}
            />
          ))}
          <path
            d="M15 66Q22 51 39 55Q36 42 57 40Q58 27 82 30C86 5 133 1 144 33Q168 27 172 49Q196 44 199 59Q211 58 215 66Z"
            fill="url(#raincut)"
          />
          <path
            d="M16 66Q20 57 38 59Q47 47 60 51C59 37 74 28 89 34C99 3 136 12 138 39Q164 41 163 57Q180 50 188 63L215 66Z"
            fill="var(--paper)"
          />
          <path
            d="M15 66Q29 62 47 63Q60 54 68 59Q71 46 89 48C90 36 109 33 116 43Q129 36 140 51Q154 50 159 62L195 66Z"
            fill="url(#raincut)"
          />
          <path d="M96 32Q102 17 118 20M120 23Q138 27 131 40M64 49Q78 29 92 42M143 45Q155 45 159 56M7 68H206M41 71H80M129 71H191M17 56L31 54M156 28L171 30" />
          <path
            d="M105 57L78 91L98 86L81 121L126 73L106 77L125 57Z"
            fill="var(--paper)"
            strokeWidth="2"
          />
          <path d="M125 57L106 77L126 73L81 121L111 82L95 85Z" fill="currentColor" />
          <path d="M105 57L126 57" stroke="var(--paper)" strokeWidth="3" />
        </g>
      ) : (
        <g>
          <g transform="translate(118 68)">
            {range(96).map((i) => (
              <path
                key={i}
                transform={`rotate(${i * 3.75})`}
                d={`M0 -32V-${i % 4 ? 37 + (i % 7) * 2 : 60 - (i % 5)}`}
                strokeWidth={i % 2 ? 0.6 : 1.1}
              />
            ))}
            <circle r="29" strokeWidth="1.6" />
            <circle r="26" strokeDasharray="1 2" />
          </g>
          <path
            d="M12 87H157Q152 81 140 82Q137 73 125 76Q116 64 105 72C102 45 64 45 62 70Q49 61 46 79Q27 75 24 83Z"
            fill="var(--paper)"
          />
          <path
            d="M15 87Q42 83 48 82Q52 72 66 77Q80 48 96 76Q105 76 112 83L151 87ZM81 102Q90 93 118 94Q132 77 145 87Q158 67 174 81Q187 78 191 91Q203 90 215 102Z"
            fill="url(#suncut)"
          />
          <path d="M68 67Q81 47 97 64M51 75Q55 68 62 74M17 91H110M47 95H84M63 99H75M119 106H210M130 110H180M107 110H121M17 83H6M190 64H221M187 68H208M25 59H51M18 54H47" />
        </g>
      )}
    </svg>
  );
});
