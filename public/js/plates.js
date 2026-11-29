// Indian number-plate rules, shared word for word by the browser (vehicle form) and the
// server (src/routes/vehicles.js imports this same file), so the two can never disagree.
// No DOM use here, so Node can load it too.

// KA05MG1909: state, district (1-2 digits), series (0-3 letters), number (4 digits).
export const STANDARD_PLATE = /^([A-Z]{2})(\d{1,2})([A-Z]{0,3})(\d{4})$/;
// 22BH6543C: year of registration, "BH", number, series letters.
export const BH_SERIES_PLATE = /^(\d{2})(BH)(\d{4})([A-Z]{1,2})$/;

/**
 * "ka-05 mg 1909" -> "KA05MG1909". Keeps only ASCII letters and digits, upper-cased.
 * Non-ASCII characters are removed before upper-casing, because toUpperCase() maps a few
 * of them onto ASCII letters (the dotless "ı" becomes "I").
 */
export function normalizePlate(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

/** True for a plate that may be added to the registry. Camera reads are never checked with this. */
export function isRegistryPlate(plate) {
  return STANDARD_PLATE.test(plate) || BH_SERIES_PLATE.test(plate);
}

/** "KA05MG1909" -> "KA 05 MG 1909", "22BH6543C" -> "22 BH 6543 C"; anything else unchanged. */
export function formatPlate(plate) {
  const parts = STANDARD_PLATE.exec(plate) ?? BH_SERIES_PLATE.exec(plate);
  return parts ? parts.slice(1).filter(Boolean).join(' ') : plate;
}
