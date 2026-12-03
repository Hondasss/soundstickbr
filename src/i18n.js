// Idioma de los mensajes del servidor (errores, registro de actividad).
// La interfaz elige el idioma y lo guarda en los ajustes; aquí solo se recuerda.
const SUPPORTED = new Set(['es', 'en']);

function systemLanguage() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase().startsWith('es') ? 'es' : 'en';
  } catch {
    return 'en';
  }
}

let current = systemLanguage();

export function setLanguage(lang) {
  if (SUPPORTED.has(lang)) current = lang;
  return current;
}

export function getLanguage() {
  return current;
}

/** Devuelve el texto en el idioma actual: `tr('Hola', 'Hello')`. */
export function tr(es, en) {
  return current === 'es' ? es : en;
}
