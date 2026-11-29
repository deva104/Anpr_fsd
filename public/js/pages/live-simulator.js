// Gate simulator panel on the Live Gate page. Every read it sends goes through the same
// ingest pipeline as a real camera: the manual route as the logged-in user, or (with
// "Send as camera") the generic-http camera route with a device token.
import { api } from '../api.js';
import { el } from '../ui.js';
import { SCENARIOS, randomVehicle } from '../scenarios.js';

const TOKEN_KEY = 'gate.cameraToken';
const CAMERA_MODE_KEY = 'gate.sendAsCamera';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// sessionStorage can throw (blocked storage); the simulator still works without it.
const session = {
  get(key) {
    try { return sessionStorage.getItem(key); } catch { return null; }
  },
  set(key, value) {
    try { sessionStorage.setItem(key, value); } catch { /* not kept */ }
  },
};

/**
 * @param {{ root: HTMLElement, onResult: (reply: object) => void }} options
 *        onResult receives the server's reply after a successful send.
 * @returns {{ setDevices: (devices: Array<object>) => void }}
 */
export function initSimulator({ root, onResult }) {
  const form = root.querySelector('#sim-form');
  const plateInput = form.elements.plate;
  const confidence = form.elements.confidence;
  const confidenceOut = root.querySelector('#sim-confidence-out');
  const deviceSelect = form.elements.deviceId;
  const directionSelect = form.elements.direction;
  const cameraMode = form.elements.asCamera;
  const tokenField = root.querySelector('#sim-token-field');
  const tokenInput = form.elements.cameraToken;
  const resultLine = root.querySelector('#sim-result');

  function showResult(text, kind = 'info') {
    resultLine.textContent = text;
    resultLine.dataset.kind = kind;
  }

  function describe(reply, read) {
    const label = `${read.plate} (${read.confidence})`;
    if (reply.status === 'debounced') return `${label}: same vehicle on this lane moments ago, merged into event #${reply.eventId} (debounced).`;
    if (reply.status === 'duplicate') return `${label}: already received (duplicate).`;
    if (reply.status === 'ok' && reply.events === 0) return 'Heartbeat accepted.';
    return `${label} -> ${reply.decision}, event #${reply.eventId}.`;
  }

  async function send(read) {
    const direction = directionSelect.value || null;
    try {
      let reply;
      if (cameraMode.checked) {
        const token = tokenInput.value.trim();
        if (!token) {
          showResult('Paste the camera token first.', 'error');
          tokenInput.focus();
          return;
        }
        // A wrong token is a 401 here, which must not log the guard out.
        reply = await api(`/ingest/http/${encodeURIComponent(token)}`, {
          method: 'POST', body: { plate: read.plate, confidence: read.confidence, direction }, redirectOn401: false,
        });
      } else {
        reply = await api('/api/ingest/manual', {
          method: 'POST', body: { deviceId: Number(deviceSelect.value), plate: read.plate, confidence: read.confidence, direction },
        });
      }
      showResult(describe(reply, read));
      onResult(reply);
    } catch (err) {
      showResult(`${read.plate} not sent: ${err.message}`, 'error');
    }
  }

  async function runScenario(scenario) {
    const times = scenario.repeat ?? 1;
    for (let i = 0; i < times; i++) {
      if (i > 0) await sleep(scenario.gapMs);
      await send({ plate: scenario.plate, confidence: scenario.confidence });
    }
  }

  // Preset buttons, generated from scenarios.js; one listener handles them all.
  const presets = root.querySelector('#presets');
  presets.replaceChildren(...SCENARIOS.map((scenario) => el('button', {
    type: 'button',
    dataset: { scenario: scenario.id },
    title: `Expected: ${scenario.expect}`,
  }, scenario.label, el('span', { className: 'preset-plate' }, `${scenario.plate} · ${scenario.confidence}${scenario.repeat ? ` · x${scenario.repeat}` : ''}`))));
  presets.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-scenario]');
    if (button) runScenario(SCENARIOS.find((s) => s.id === button.dataset.scenario));
  });

  // Custom entry.
  confidence.addEventListener('input', () => { confidenceOut.value = confidence.value; });
  plateInput.addEventListener('input', () => plateInput.setCustomValidity(''));

  function plateIsUsable() {
    const letters = plateInput.value.replace(/[^A-Za-z0-9]/g, '');
    plateInput.setCustomValidity(letters.length >= 4 && letters.length <= 12 ? '' : 'Enter 4 to 12 letters or digits, for example KA05MG1909.');
    return plateInput.reportValidity();
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!plateIsUsable()) return;
    send({ plate: plateInput.value, confidence: Number(confidence.value) });
  });

  root.querySelector('#sim-random').addEventListener('click', () => {
    const vehicle = randomVehicle();
    plateInput.value = vehicle.plate;
    plateInput.setCustomValidity('');
    confidence.value = String(vehicle.confidence);
    confidenceOut.value = confidence.value;
    send(vehicle);
  });

  // "Send as camera": the token is typed once and kept for this tab (sessionStorage).
  function applyCameraMode() {
    tokenField.hidden = !cameraMode.checked;
    deviceSelect.disabled = cameraMode.checked; // the token decides the device
  }
  tokenInput.value = session.get(TOKEN_KEY) ?? '';
  cameraMode.checked = session.get(CAMERA_MODE_KEY) === '1';
  applyCameraMode();
  cameraMode.addEventListener('change', () => {
    session.set(CAMERA_MODE_KEY, cameraMode.checked ? '1' : '0');
    applyCameraMode();
  });
  tokenInput.addEventListener('input', () => session.set(TOKEN_KEY, tokenInput.value.trim()));

  return {
    /** Fill the device list (enabled devices), keeping the current choice when possible. */
    setDevices(devices) {
      const previous = deviceSelect.value;
      const usable = devices.filter((d) => d.enabled);
      deviceSelect.replaceChildren(...usable.map((d) => el('option', { value: d.id }, `${d.name} (${d.direction})`)));
      const keep = usable.find((d) => String(d.id) === previous) ?? usable.find((d) => d.adapter_type === 'manual') ?? usable[0];
      if (keep) deviceSelect.value = String(keep.id);
    },
  };
}
