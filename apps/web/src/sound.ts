import { useEffect, useRef, useState } from "react";
import { type Observation, plate } from "./model";

function instrument() {
  const context = new AudioContext();
  const output = context.createGain();
  output.gain.value = 0;
  output.connect(context.destination);
  const noise = context.createBuffer(1, context.sampleRate * 3, context.sampleRate);
  const samples = noise.getChannelData(0);
  for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1;
  function layer(frequency: number, type: BiquadFilterType) {
    const source = context.createBufferSource();
    source.buffer = noise;
    source.loop = true;
    const filter = context.createBiquadFilter();
    filter.type = type;
    filter.frequency.value = frequency;
    const gain = context.createGain();
    gain.gain.value = 0;
    source.connect(filter).connect(gain).connect(output);
    source.start();
    return gain.gain;
  }
  const wind = layer(310, "lowpass"),
    rain = layer(3400, "highpass"),
    scratch = layer(1900, "bandpass"),
    thunder = layer(96, "lowpass");
  let last: bigint | undefined;
  let season: bigint | undefined;
  let bell = false;
  return {
    play(view: Observation | undefined, silent: boolean) {
      const t = context.currentTime;
      output.gain.setTargetAtTime(silent || !view ? 0 : 0.32, t, 0.03);
      if (!view || silent) return;
      const { ratio, result } = plate(view.market);
      wind.setTargetAtTime(0.02 + Math.min(0.2, ratio * 0.08), t, 0.45);
      rain.setTargetAtTime(Math.max(0, Math.min(0.06, (ratio - 0.65) * 0.05)), t, 0.3);
      if (view.market.seasonSamples !== last && last !== undefined) {
        scratch.setValueAtTime(0.03, t);
        scratch.setTargetAtTime(0, t, 0.022);
      }
      if (season === view.market.seasonId && result && !bell && !result.void) {
        thunder.setValueAtTime(3, t);
        thunder.setTargetAtTime(0, t, 0.65);
      }
      last = view.market.seasonSamples;
      season = view.market.seasonId;
      bell = !!result;
    },
    close: () => context.close(),
  };
}
export function preference(key: string) {
  try {
    return localStorage.getItem(`vg:${key}`);
  } catch {
    return null;
  }
}
export function remember(key: string, value: string) {
  try {
    localStorage.setItem(`vg:${key}`, value);
  } catch {
    /* Optional preferences can be ephemeral. */
  }
}
export function useSound(view: Observation | undefined, frozen: boolean) {
  const [muted, setMuted] = useState(() => preference("mute") === "yes");
  const sound = useRef<ReturnType<typeof instrument> | null>(null);
  useEffect(() => {
    function start() {
      if (typeof AudioContext !== "undefined") sound.current = instrument();
    }
    window.addEventListener("click", start, { once: true, capture: true });
    return () => {
      window.removeEventListener("click", start, true);
      void sound.current?.close();
    };
  }, []);
  useEffect(() => sound.current?.play(view, muted || frozen), [view, muted, frozen]);
  return {
    muted,
    toggle: () => {
      remember("mute", muted ? "no" : "yes");
      setMuted(!muted);
    },
  };
}
