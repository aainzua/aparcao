/**
 * Formatea céntimos de euro con convención española (`1,20 €`, `15,00 €`).
 */
export function formatEur(minorUnits: number): string {
  if (!Number.isFinite(minorUnits)) {
    return '0,00 €';
  }
  const truncated = Math.trunc(minorUnits);
  const sign = truncated < 0 ? '-' : '';
  const abs = Math.abs(truncated);
  const euros = Math.floor(abs / 100);
  const cents = abs % 100;
  return `${sign}${euros},${String(cents).padStart(2, '0')} €`;
}

/**
 * Formatea una duración en segundos al estilo `1 h 00 min` / `45 min`.
 */
export function formatDurationSpanish(durationSeconds: number): string {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return '0 min';
  }
  const totalMinutes = Math.round(durationSeconds / 60);
  if (totalMinutes <= 0) {
    return '0 min';
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) {
    return `${minutes} min`;
  }
  return `${hours} h ${String(minutes).padStart(2, '0')} min`;
}

function formatHms(seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Formatea una cuenta atrás en `HH:MM:SS` truncada en `00:00:00`.
 */
export function formatCountdown(remainingSeconds: number): string {
  return formatHms(remainingSeconds);
}

/**
 * Formatea un tiempo transcurrido en `HH:MM:SS` truncado en `00:00:00`.
 */
export function formatElapsed(elapsedSeconds: number): string {
  return formatHms(elapsedSeconds);
}

/**
 * Formatea una fecha ISO-8601 a hora local `HH:MM`.
 */
export function formatClockTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return '--:--';
  }
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/**
 * Formatea una fecha ISO-8601 a fecha corta `DD/MM/YYYY`.
 */
export function formatShortDate(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return iso;
  }
  const date = new Date(ms);
  const day = String(date.getDate()).padStart(2, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const year = String(date.getFullYear());
  return `${day}/${month}/${year}`;
}

/**
 * Formatea una fecha ISO-8601 a fecha y hora corta `DD/MM HH:MM`.
 */
export function formatShortDateTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return iso;
  }
  const date = new Date(ms);
  const day = String(date.getDate()).padStart(2, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${day}/${month} ${hours}:${minutes}`;
}

/**
 * Formatea una matrícula española (`1234 ABC`) o colapsa espacios en formatos alternativos.
 */
export function formatPlateDisplay(plate: string): string {
  const compact = plate.trim().toUpperCase().replace(/[\s-]+/g, '');
  if (/^\d{4}[A-Z]{3}$/.test(compact)) {
    return `${compact.slice(0, 4)} ${compact.slice(4)}`;
  }
  return plate.trim().toUpperCase().replace(/\s+/g, ' ');
}
