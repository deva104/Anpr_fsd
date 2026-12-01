// "Open a gate by hand" on the Live Gate page (POST /api/gate/:deviceId/open). A guard must
// say why: the reason is stored with the gate command and written to the audit log. Opened
// from a lane's "Open gate" button (that lane chosen) or with the O shortcut.
import { api } from '../api.js';
import { el, showErrors, toast } from '../ui.js';

const REASON_LABEL = {
  emergency: 'Emergency vehicle',
  resident_unregistered: 'Resident without registered vehicle',
  delivery_phone: 'Delivery confirmed by phone',
  other: 'Other',
};

/**
 * @param {{ dialog: HTMLDialogElement, getDevices: () => Array<object> }} options
 * @returns {{ open: (deviceId?: number) => void }}
 */
export function initManualOpen({ dialog, getDevices }) {
  const form = dialog.querySelector('form');
  const { deviceId: laneSelect, note } = form.elements;
  const noteNeed = dialog.querySelector('#open-note-need');
  const submit = form.querySelector('button[type="submit"]');

  const chosenReason = () => form.elements.reason.value; // RadioNodeList: '' when none chosen

  function problems() {
    const reason = chosenReason();
    return {
      deviceId: laneSelect.value ? '' : 'Choose the lane to open.',
      reason: reason ? '' : 'Choose why the gate is being opened.',
      note: reason === 'other' && !note.value.trim() ? 'Say why the gate is being opened.' : '',
    };
  }

  // "Other" makes the note required; say so next to its label as soon as it is picked.
  form.addEventListener('change', () => {
    noteNeed.textContent = chosenReason() === 'other' ? '(required)' : '(optional)';
    if (form.querySelector('[aria-invalid="true"]')) showErrors(form, problems(), { focus: false });
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!showErrors(form, problems())) return;
    const device = getDevices().find((d) => d.id === Number(laneSelect.value));
    submit.disabled = true;
    try {
      await api(`/api/gate/${laneSelect.value}/open`, { method: 'POST', body: { reason: chosenReason(), note: note.value } });
      dialog.close();
      toast(`Gate opened: ${device?.name ?? 'lane'} (${REASON_LABEL[chosenReason()]}).`);
    } catch (err) {
      // The server checks the same rules; its message goes under the field it names.
      const field = ['reason', 'note'].includes(err.data?.field) ? err.data.field : '';
      showErrors(form, { [field]: err.status === 404 ? 'That lane no longer exists.' : err.message });
    } finally {
      submit.disabled = false;
    }
  });

  dialog.querySelector('#open-cancel').addEventListener('click', () => dialog.close());

  return {
    open(deviceId = null) {
      const devices = getDevices();
      laneSelect.replaceChildren(...devices.map((d) => el('option', { value: String(d.id) },
        `${d.name} (${d.direction})${d.enabled ? '' : ', camera disabled'}`)));
      form.reset();
      noteNeed.textContent = '(optional)';
      if (deviceId !== null) laneSelect.value = String(deviceId);
      showErrors(form, {}, { focus: false });
      dialog.showModal();
      // From a lane's own button the lane is already chosen: start at the reason.
      (deviceId !== null ? form.querySelector('input[name="reason"]') : laneSelect).focus();
    },
  };
}
