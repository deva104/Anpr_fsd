// The add / edit vehicle form, in a native <dialog>, used on the Vehicles page and (for an
// admin, from an unknown or review read) on Live Gate. The dialog is built here, once, so
// both pages get exactly the same form. Each field is checked in the browser with the same
// plate rules the server uses (plates.js). Problems are shown with the shared error summary
// (showErrors in ui.js). If the server still refuses (a plate someone else registered a
// moment ago gets 409), its message goes under the field it names.
import { api } from '../api.js';
import { el, formatPlate, showErrors, toDateInput } from '../ui.js';
import { phoneProblem, plateProblem } from '../vehicle-rules.js';

// One check per field that needs more than "fits in maxlength". Each returns '' when the
// value is fine, otherwise the message to show. `form` gives access to the other fields.
const CHECKS = {
  // The same checks as the CSV import preview (vehicle-rules.js).
  plate: plateProblem,
  owner_name: (value) => (value.trim() ? '' : "Enter the owner's name."),
  phone: phoneProblem,
  category: (value) => (value ? '' : 'Choose a category.'),
  valid_until: (value, form) => {
    const from = form.elements.valid_from.value;
    // 'YYYY-MM-DD' strings compare in date order.
    return value && from && value < from ? 'Must not be before "Valid from".' : '';
  },
};

/* ---------- The dialog's markup ---------- */

const optional = () => el('span', { className: 'muted' }, ' (optional)');

/** One labelled control with its hint and its (empty) error message under it. */
function field({ id, label, control, hint = null, isOptional = false, wide = false }) {
  const describedBy = [hint ? `${id}-hint` : null, `${id}-error`].filter(Boolean).join(' ');
  control.setAttribute('aria-describedby', describedBy);
  return el('div', { className: wide ? 'field wide' : 'field' },
    el('label', { for: id }, label, isOptional ? optional() : null),
    control,
    hint ? el('span', { className: 'hint', id: `${id}-hint` }, hint) : null,
    el('span', { className: 'field-error', id: `${id}-error` }));
}

const options = (pairs) => pairs.map(([value, text]) => el('option', { value }, text));

function buildDialog() {
  const input = (attrs) => el('input', attrs);
  return el('dialog', { id: 'vehicle-dialog', className: 'vehicle-dialog', 'aria-labelledby': 'vehicle-dialog-title' },
    el('h2', { id: 'vehicle-dialog-title' }, 'Add vehicle'),
    el('form', { id: 'vehicle-form', className: 'vehicle-form', novalidate: true, autocomplete: 'off' },
      field({
        id: 'v-plate', label: 'Plate', hint: 'Like KA05MG1909 or 22BH6543C. Spaces and dashes are ignored.',
        control: input({ id: 'v-plate', name: 'plate', required: true, maxlength: 20, spellcheck: 'false', autocapitalize: 'characters', placeholder: 'KA05MG1909', autofocus: true }),
      }),
      // Owner and phone describe someone else, so the browser must not offer the admin's own.
      field({ id: 'v-owner', label: 'Owner name', control: input({ id: 'v-owner', name: 'owner_name', required: true, maxlength: 80 }) }),
      field({ id: 'v-flat', label: 'Flat', isOptional: true, control: input({ id: 'v-flat', name: 'flat', maxlength: 20, placeholder: 'A-503' }) }),
      field({
        id: 'v-phone', label: 'Phone', isOptional: true,
        control: input({ id: 'v-phone', name: 'phone', type: 'tel', inputmode: 'tel', maxlength: 20, placeholder: '98xxxxxxxx' }),
      }),
      field({
        id: 'v-category', label: 'Category',
        control: el('select', { id: 'v-category', name: 'category', required: true },
          options([['', 'Choose...'], ['resident', 'Resident'], ['staff', 'Staff'], ['visitor', 'Visitor'], ['delivery', 'Delivery']])),
      }),
      field({
        id: 'v-status', label: 'Status',
        control: el('select', { id: 'v-status', name: 'status' }, options([['allowed', 'Allowed'], ['blocked', 'Blocked (gate refuses it)']])),
      }),
      el('fieldset', { className: 'wide pass-dates' },
        el('legend', {}, 'Pass dates (optional, for visitors and deliveries)'),
        field({ id: 'v-from', label: 'Valid from', control: input({ id: 'v-from', name: 'valid_from', type: 'date' }) }),
        field({ id: 'v-until', label: 'Valid until (whole day)', control: input({ id: 'v-until', name: 'valid_until', type: 'date' }) })),
      field({
        id: 'v-notes', label: 'Notes', isOptional: true, wide: true,
        control: el('textarea', { id: 'v-notes', name: 'notes', rows: 2, maxlength: 500 }),
      }),
      el('div', { className: 'actions wide' },
        el('button', { type: 'button', id: 'vehicle-cancel' }, 'Cancel'),
        el('button', { type: 'submit', className: 'primary', id: 'vehicle-save' }, 'Save'))));
}

/* ---------- Behaviour ---------- */

/**
 * @param {{ onSaved: (vehicle: object, { isNew: boolean }) => void }} options
 * @returns {{ open: (vehicle?: object|null, prefill?: { plate?: string, owner_name?: string,
 *            category?: string, status?: string, notes?: string }) => void }}
 *          open() adds, open(vehicle) edits, open(null, { plate, ... }) adds with fields filled in
 */
export function createVehicleForm({ onSaved }) {
  const dialog = buildDialog();
  document.body.append(dialog);
  const form = dialog.querySelector('form');
  const title = dialog.querySelector('h2');
  const saveButton = dialog.querySelector('button[type="submit"]');
  const inputs = [...form.elements].filter((element) => element.name);

  // Closure state: which vehicle is open, its values when the form was filled in, and the
  // problems shown right now (field name -> message).
  let editing = null;
  let initial = {};
  let errors = {};

  /** The message for one field: '' when it is fine. */
  function problemWith(input) {
    // A half-typed date has an empty .value but validity.badInput set.
    if (input.validity.badInput) return 'Enter a complete date or clear the field.';
    return CHECKS[input.name]?.(input.value, form) ?? '';
  }

  /** Re-check one field and update what is shown, without moving focus. */
  function recheck(input) {
    errors = { ...errors, [input.name]: problemWith(input) };
    delete errors[''];
    showErrors(form, errors, { focus: false });
  }

  const currentValues = () => Object.fromEntries(new FormData(form));

  // While typing, re-check only a field that already shows a problem, so the message goes
  // away as soon as it is fixed but nobody is told off halfway through typing.
  form.addEventListener('input', (event) => {
    const input = event.target;
    if (input.getAttribute('aria-invalid') === 'true') recheck(input);
    if (input.name === 'valid_from' && form.elements.valid_until.value) recheck(form.elements.valid_until);
  });
  // Leaving a changed field checks it fully.
  form.addEventListener('change', (event) => {
    if (event.target.name) recheck(event.target);
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    // Check every field (not stopping at the first) so all problems show at once.
    errors = Object.fromEntries(inputs.map((input) => [input.name, problemWith(input)]));
    if (!showErrors(form, errors)) return;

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
      const field = err.data?.field && form.elements[err.data.field] ? err.data.field : '';
      const message = err.status === 403 ? 'Only an admin can change vehicles.' : err.message;
      errors = { [field]: message };
      showErrors(form, errors);
    } finally {
      saveButton.disabled = false;
    }
  });

  dialog.querySelector('#vehicle-cancel').addEventListener('click', () => dialog.close());

  return {
    /** Open empty to add a vehicle, filled in to edit one, or with a plate to register a read. */
    open(vehicle = null, prefill = {}) {
      editing = vehicle;
      form.reset();
      // A new vehicle may start filled in: a plate from a read, or (Reports' "Block") a plate
      // with status, category, owner and a note ready to save.
      if (!vehicle) {
        for (const name of ['plate', 'owner_name', 'category', 'status', 'notes']) {
          if (prefill[name]) form.elements[name].value = prefill[name];
        }
      }
      errors = {};
      showErrors(form, errors, { focus: false });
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
