// The blocked-vehicle alarm: a short double beep made with the Web Audio API (no sound file).
// Mute is a per-browser preference (prefs.js), also set from the Account page.
import { getPref, setPref } from './prefs.js';

const BEEP_HZ = 880;
const BEEP_SECONDS = 0.15;
const BEEP_GAP_SECONDS = 0.1;

export function createAlarm() {
  let context = null;
  // Read every time rather than kept, so a change made on the Account page in another tab
  // applies to the next blocked car.
  const muted = () => !getPref('alarm');

  // Browsers only allow audio after the person has interacted with the page, so the audio
  // context is created (or resumed) on the first click or key press.
  function unlock() {
    context ??= new AudioContext();
    if (context.state === 'suspended') context.resume();
  }
  window.addEventListener('pointerdown', unlock, { once: true });
  window.addEventListener('keydown', unlock, { once: true });

  return {
    /** Play the alarm. Returns false if muted or sound is not allowed yet (no click on the page). */
    beep() {
      if (muted() || context?.state !== 'running') return false;
      const start = context.currentTime;
      for (const offset of [0, BEEP_SECONDS + BEEP_GAP_SECONDS]) {
        const tone = context.createOscillator();
        const volume = context.createGain();
        tone.type = 'square';
        tone.frequency.value = BEEP_HZ;
        volume.gain.value = 0.15;
        tone.connect(volume).connect(context.destination);
        tone.start(start + offset);
        tone.stop(start + offset + BEEP_SECONDS);
      }
      return true;
    },
    isMuted: muted,
    setMuted(value) {
      setPref('alarm', !value);
    },
  };
}
