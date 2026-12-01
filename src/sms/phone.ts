/**
 * A Nigerian phone number in E.164 (`+2348031234567`), from the ways people
 * type it: `0803 123 4567`, `08031234567`, `2348031234567`, `+234 803…`.
 * Null when it isn't a Nigerian mobile number.
 */
export function nigerianE164(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = raw.replace(/[\s\-().]/g, '');
  let national: string | null = null;
  if (/^\+?234[789]\d{9}$/.test(digits))
    national = digits.replace(/^\+?234/, '');
  else if (/^0[789]\d{9}$/.test(digits)) national = digits.slice(1);
  return national ? `+234${national}` : null;
}

/** `+234803***4567`, for logs and responses. */
export function maskPhone(e164: string): string {
  return e164.length > 8 ? `${e164.slice(0, 7)}***${e164.slice(-4)}` : '***';
}
