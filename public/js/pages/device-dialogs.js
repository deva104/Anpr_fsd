// The two dialogs of the Devices page:
//   createDeviceForm   add or edit a device (name, input type, direction)
//   createSetupDialog  what to enter into the camera: its URL, its token (only right after
//                      create or rotate, the one time it exists outside the camera) and the
//                      adapter's setup instructions, each with a Copy button.
import { api } from '../api.js';
import { confirmDialog, el } from '../ui.js';

const CHECKS = {
  name: (value) => (value.trim() ? '' : 'Enter a name for the device.'),
  adapter_type: (value) => (value ? '' : 'Choose an input type.'),
};

/**
 * @param {{ dialog: HTMLDialogElement, onSaved: (reply: object, { isNew: boolean }) => void }} options
 *        reply is the server's: { device, token, url, setup } after create, { device } after edit.
 */
export function createDeviceForm({ dialog, onSaved }) {
  const form = dialog.querySelector('form');
  const title = dialog.querySelector('h2');
  const formError = dialog.querySelector('.form-error');
  const saveButton = form.querySelector('button[type="submit"]');
  const typeSelect = form.elements.adapter_type;
  const inputs = [...form.elements].filter((element) => element.name);

  // Closure state: the input types offered, the device being edited, and its values when opened.
  let adapters = [];
  let editing = null;
  let initial = {};

  function showError(input, message) {
    input.setCustomValidity(message);
    if (message) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
    document.getElementById(`${input.id}-error`).textContent = message;
  }

  function checkField(input) {
    const message = CHECKS[input.name]?.(input.value) ?? '';
    showError(input, message);
    return message === '';
  }

  function showFormError(message) {
    formError.textContent = message;
    formError.hidden = !message;
  }

  // FormData leaves out disabled controls, so an edit never sends the (fixed) input type.
  const currentValues = () => Object.fromEntries(new FormData(form));

  function fillTypes(device) {
    const options = adapters.map(({ type, label }) => el('option', { value: type }, label));
    // A device whose adapter file was removed still shows its type while being edited.
    if (device && !adapters.some(({ type }) => type === device.adapter_type)) {
      options.push(el('option', { value: device.adapter_type }, device.adapter_label));
    }
    typeSelect.replaceChildren(el('option', { value: '' }, 'Choose...'), ...options);
  }

  form.addEventListener('input', (event) => {
    if (event.target.getAttribute('aria-invalid') === 'true') checkField(event.target);
  });
  form.addEventListener('change', (event) => checkField(event.target));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    showFormError('');
    if (inputs.map(checkField).includes(false)) {
      form.querySelector('[aria-invalid="true"]').focus();
      return;
    }

    let body = currentValues();
    if (editing) {
      // Only what changed, so the audit log shows exactly what this admin changed.
      body = Object.fromEntries(Object.entries(body).filter(([name, value]) => value !== initial[name]));
      if (Object.keys(body).length === 0) {
        dialog.close();
        return;
      }
    }

    saveButton.disabled = true;
    try {
      const reply = editing
        ? await api(`/api/devices/${editing.id}`, { method: 'PUT', body })
        : await api('/api/devices', { method: 'POST', body });
      const isNew = !editing;
      dialog.close();
      onSaved(reply, { isNew });
    } catch (err) {
      // The server names the field it refused (a name already in use gets 409).
      const input = err.data?.field ? form.elements[err.data.field] : null;
      if (input) {
        showError(input, err.message);
        input.focus();
      } else {
        showFormError(err.status === 403 ? 'Only an admin can change devices.' : err.message);
      }
    } finally {
      saveButton.disabled = false;
    }
  });

  dialog.querySelector('#device-cancel').addEventListener('click', () => dialog.close());

  return {
    /** @param {Array<{ type: string, label: string }>} list  from GET /api/adapters */
    setAdapters(list) {
      adapters = list;
    },

    /** Open empty to add a device, or filled in to edit one. */
    open(device = null) {
      editing = device;
      form.reset();
      fillTypes(device);
      inputs.forEach((input) => showError(input, ''));
      showFormError('');
      title.textContent = device ? `Edit ${device.name}` : 'Add device';
      typeSelect.disabled = device !== null;
      if (device) {
        form.elements.name.value = device.name;
        typeSelect.value = device.adapter_type;
        form.elements.direction.value = device.direction;
      }
      initial = currentValues();
      dialog.showModal();
    },
  };
}

const COPY_LABELS = { 'setup-url': 'Camera URL', 'setup-token': 'Token', 'setup-text': 'Setup instructions' };
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Select a field's or block's text, so Ctrl+C copies it when the Clipboard API is not allowed. */
function selectText(node) {
  node.focus();
  if (node instanceof HTMLInputElement) {
    node.select();
    return;
  }
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
}

/** @param {HTMLDialogElement} dialog */
export function createSetupDialog(dialog) {
  const find = (selector) => dialog.querySelector(selector);
  const parts = {
    title: find('h2'),
    once: find('#setup-once'),
    noToken: find('#setup-no-token'),
    urlRow: find('#setup-url-row'),
    url: find('#setup-url'),
    tokenRow: find('#setup-token-row'),
    token: find('#setup-token'),
    localhost: find('#setup-localhost'),
    text: find('#setup-text'),
    status: find('#setup-copy-status'),
  };

  // Closure state: is a fresh token on screen, and has the admin copied anything yet?
  let tokenOnScreen = false;
  let copied = false;

  async function copy(id) {
    const source = find(`#${id}`);
    const value = source instanceof HTMLInputElement ? source.value : source.textContent;
    try {
      // Needs a secure page (https, or http on localhost); a page opened by LAN address over
      // plain http has no navigator.clipboard, which also lands in catch.
      await navigator.clipboard.writeText(value);
      copied = true;
      parts.status.textContent = `${COPY_LABELS[id]} copied.`;
    } catch {
      selectText(source);
      parts.status.textContent = 'The browser did not allow copying. The text is selected: press Ctrl+C.';
    }
  }

  // One listener for the three Copy buttons.
  dialog.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-copy]');
    if (button) copy(button.dataset.copy);
  });
  // Ctrl+C on the selected text counts as copied too.
  dialog.addEventListener('copy', () => {
    copied = true;
  });
  // Clicking a read-only field selects all of it, ready to copy.
  for (const input of [parts.url, parts.token]) input.addEventListener('focus', () => input.select());

  async function close() {
    if (tokenOnScreen && !copied) {
      const sure = await confirmDialog(
        'Close without copying? The token cannot be shown again; you would have to rotate it to get a new one.',
        { confirmLabel: 'Close anyway', danger: true });
      if (!sure) return;
    }
    dialog.close();
  }
  find('#setup-done').addEventListener('click', close);
  // Escape goes through the same check instead of closing straight away.
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    close();
  });

  return {
    /**
     * @param {{ title: string, url: string|null, token: string|null, setup: string,
     *           tokenHidden?: boolean }} details
     *        token: only right after create or rotate. tokenHidden: the device has a token
     *        that cannot be shown (the later "Setup" view), so say how to get a new one.
     */
    show({ title, url, token, setup, tokenHidden = false }) {
      tokenOnScreen = Boolean(token);
      copied = false;
      parts.title.textContent = title;
      parts.once.hidden = !token;
      parts.noToken.hidden = !tokenHidden;
      parts.urlRow.hidden = !url;
      parts.url.value = url ?? '';
      parts.tokenRow.hidden = !token;
      parts.token.value = token ?? '';
      parts.localhost.hidden = !url || !LOCAL_HOSTS.has(location.hostname);
      parts.text.textContent = setup;
      parts.status.textContent = '';
      dialog.showModal();
    },
  };
}
