// ISO 6346 container numbers: 4 letters + 6 digits + 1 check digit, e.g. OOCU6323280.
export function cleanNumber(s: string) {
  return s.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

export function checkDigitOk(n: string): boolean | null {
  if (!/^[A-Z]{4}\d{7}$/.test(n)) return null;
  const val = (ch: string) => {
    if (/\d/.test(ch)) return +ch;
    // Letter values skip multiples of 11.
    let v = 10;
    for (let c = 65; c <= ch.charCodeAt(0); c++) {
      if (c > 65) v++;
      if (v % 11 === 0) v++;
    }
    return v;
  };
  let sum = 0;
  for (let i = 0; i < 10; i++) sum += val(n[i]) * 2 ** i;
  return (sum % 11) % 10 === +n[10];
}
