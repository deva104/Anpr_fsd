// The add / edit vehicle form, in a native <dialog>. Each field is checked in the browser
// with the same plate rules the server uses (plates.js); a problem is set on the input with
// setCustomValidity() and written under it. If the server still refuses (a plate someone
// else registered a moment ago gets 409), its message goes under the field it names.
import { api } from '../api.js';
import { isRegistryPlate, normalizePlate } from '../plates.js';
import { formatPlate, toDateInput } from '../ui.js';

const PHONE = /^\+?\d{7,15}$/;

// One check per field that needs more than "fits in maxlength". Each returns '' when the
// value is fine, otherwise the message to show. `form` gives access to the other fields.
const CHECKS = {
  plate(value) {
    const plate = normalizePlate(value);
    if (!plate) return 'Enter the number plate.';
    if (!isRegistryPlate(plate)) return `"${plate}" is not an Indian plate. Use the form KA05MG1909 or 22BH6543C.`;
    return '';
  },
  owner_name: (value) => (value.trim() ? '' : "Enter the owner's name."),
  phone: (value) => (!value.trim() || PHONE.test(value.replace(/[\s()-]/g, '')) ? '' : 'Use 7 to 15 digits, optionally starting with +.'),
  category: (value) => (value ? '' : 'Choose a category.'),
  valid_until: (value, form) => {
    const from = form.elements.valid_from.value;
    // 'YYYY-MM-DD' strings compare in date order.
    return value && from && value < from ? 'Must not be before "Valid from".' : '';
  },
};

/**
 * @param {{ dialog: HTMLDialogElement, onSaved: (vehicle: object, { isNew: boolean }) => void }} options
 * @returns {{ open: (vehicle?: object) => void }}
 */
export function createVehicleForm({ dialog, onSaved }) {
  const form = dialog.querySelector('form');
  const title = dialog.querySelector('h2');
  const formError = dialog.querySelector('.form-error');
  const saveButton = dialog.querySelector('button[type="submit"]');
  const inputs = [...form.elements].filter((element) => element.name);

  // Closure state: which vehicle is open, and its values when the form was filled in.
  let editing = null;
  let initial = {};

  // Every input has a message box with its id plus "-error", linked by aria-describedby.
  const errorBox = (input) => document.getElementById(`${input.id}-error`);

  function showError(input, message) {
    input.setCustomValidity(message);
    if (message) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
    errorBox(input).textContent = message;
  }

  /** Check one field and show the result. Returns true when it is fine. */
  function checkField(input) {
    const check = CHECKS[input.name];
    // A half-typed date has an empty .value but validity.badInput set.
    const message = input.validity.badInput ? 'Enter a complete date or clear the field.' : (check?.(input.value, form) ?? '');
    showError(input, message);
    return message === '';
  }

  function showFormError(message) {
    formError.textContent = message;
    formError.hidden = !message;
  }

  const currentValues = () => Object.fromEntries(new FormData(form));

  // While typing, re-check only a field that already shows a problem, so the message goes
  // away as soon as it is fixed but nobody is told off halfway through typing.
  form.addEventListener('input', (event) => {
    const input = event.target;
    if (input.getAttribute('aria-invalid') === 'true') checkField(input);
    if (input.name === 'valid_from' && form.elements.valid_until.value) checkField(form.elements.valid_until);
  });
  // Leaving a changed field checks it fully.
  form.addEventListener('change', (event) => checkField(event.target));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    showFormError('');
    // Check every field (not stopping at the first) so all problems show at once.
    const results = inputs.map(checkField);
    if (results.includes(false)) {
      form.querySelector('[aria-invalid="true"]').focus();
      return;
    }

    const values = currentValues();
    let body = values;
    if (editing) {
      // Send only what changed: the server keeps the rest, and the audit log shows exactly
      // what this admin changed.
      body = Object.fromEntries(Object.entries(values).filter(([name, value]) => value !== initial[name]));
      if (Object.keys(body).length === 0) {
        dialog.close();
        return;
      }
    }

    saveButton.disabled = true;
    try {
      const { vehicle } = editing
        ? await api(`/api/vehicles/${editing.id}`, { method: 'PUT', body })
        : await api('/api/vehicles', { method: 'POST', body });
      const isNew = !editing;
      dialog.close();
      onSaved(vehicle, { isNew });
    } catch (err) {
      const field = err.data?.field;
      const input = field ? form.elements[field] : null;
      if (input) {
        showError(input, err.message);
        input.focus();
      } else {
        showFormError(err.status === 403 ? 'Only an admin can change vehicles.' : err.message);
      }
    } finally {
      saveButton.disabled = false;
    }
  });

  dialog.querySelector('#vehicle-cancel').addEventListener('click', () => dialog.close());

  return {
    /** Open empty to add a vehicle, or filled in to edit one. */
    open(vehicle = null) {
      editing = vehicle;
      form.reset();
      inputs.forEach((input) => showError(input, ''));
      showFormError('');
      title.textContent = vehicle ? `Edit ${formatPlate(vehicle.plate)}` : 'Add vehicle';
      if (vehicle) {
        const { elements } = form;
        elements.plate.value = vehicle.plate;
        elements.owner_name.value = vehicle.owner_name;
        elements.flat.value = vehicle.flat ?? '';
        elements.phone.value = vehicle.phone ?? '';
        elements.category.value = vehicle.category;
        elements.status.value = vehicle.status;
        elements.valid_from.value = toDateInput(vehicle.valid_from);
        elements.valid_until.value = toDateInput(vehicle.valid_until);
        elements.notes.value = vehicle.notes ?? '';
      }
      initial = currentValues();
      dialog.showModal();
    },
  };
}
