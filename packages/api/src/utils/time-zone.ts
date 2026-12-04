/** True when `value` is an IANA time zone the runtime knows (e.g. "Africa/Nairobi"). */
export function isValidTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
