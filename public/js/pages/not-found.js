// 404 page: the same shell as every page. Someone who is not logged in stays here (no
// redirect to the login page); someone who is sees their name and their links.
import { initNav } from '../nav.js';
import '../ui.js'; // toasts, offline banner and the error handler, like every page

initNav({ optional: true });
