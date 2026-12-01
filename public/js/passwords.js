// Password rules in the browser: the same as the server's (src/passwords.js), shown as a live
// checklist so a person sees what is still missing while typing. The server checks them again.
import { el } from './ui.js';

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;

const PROBLEM = {
  length: `Use ${PASSWORD_MIN} to ${PASSWORD_MAX} characters.`,
  username: 'Do not use your username in the password.',
  different: 'Choose a password different from your current one.',
  match: 'The two new passwords do not match. Type the same password in both boxes.',
};

/**
 * Each rule and whether this password meets it. current and confirm are only checked when
 * given (the Account page has both; adding a user has neither).
 * @param {string} password
 * @param {{ username?: string, current?: string, confirm?: string }} [context]
 * @returns {Array<{ id: string, text: string, met: boolean }>}
 */
export function passwordRules(password, { username = '', current, confirm } = {}) {
  const typed = password !== '';
  const rules = [
    { id: 'length', text: `At least ${PASSWORD_MIN} characters`, met: password.length >= PASSWORD_MIN && password.length <= PASSWORD_MAX },
    { id: 'username', text: 'Does not contain the username', met: typed && !(username && password.toLowerCase().includes(username.toLowerCase())) },
  ];
  if (current !== undefined) rules.push({ id: 'different', text: 'Different from the current password', met: typed && password !== current });
  if (confirm !== undefined) rules.push({ id: 'match', text: 'Typed the same in both new password boxes', met: typed && password === confirm });
  return rules;
}

/** The first rule not met, as a sentence for the error summary; '' when all are met. */
export function passwordProblem(password, context) {
  const missed = passwordRules(password, context).find((rule) => !rule.met);
  return missed ? PROBLEM[missed.id] : '';
}

/** Draw the checklist. Each line says "Done" or "Not yet" in words: colour is never the only signal. */
export function renderChecklist(list, rules) {
  list.replaceChildren(...rules.map((rule) => el('li', { dataset: { met: String(rule.met) } },
    el('span', { className: 'rule-state' }, rule.met ? 'Done' : 'Not yet'), ` ${rule.text}`)));
}

/**
 * "Show" buttons next to password boxes (class show-password, aria-controls = the box's id).
 * One listener for the whole page. The button keeps its name; aria-pressed says whether the
 * password is showing, so a screen reader hears "Show, toggle button, pressed".
 */
export function wireShowPasswordButtons(root = document) {
  root.addEventListener('click', (event) => {
    const button = event.target.closest('button.show-password');
    if (!button) return;
    const input = document.getElementById(button.getAttribute('aria-controls'));
    if (!input) return;
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    button.setAttribute('aria-pressed', String(show));
  });
}

/** Hide every shown password again (a dialog closing, a form saved). */
export function hidePasswords(root) {
  for (const button of root.querySelectorAll('button.show-password[aria-pressed="true"]')) {
    const input = document.getElementById(button.getAttribute('aria-controls'));
    if (input) input.type = 'password';
    button.setAttribute('aria-pressed', 'false');
  }
}
