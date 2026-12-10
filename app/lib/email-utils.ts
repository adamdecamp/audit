/** An Official Email address the Directory and notifications accept: at most 254 characters, in the usual local@domain.tld form. */
export const validEmail = (value: string) =>
  value.length <= 254 && /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(value);
