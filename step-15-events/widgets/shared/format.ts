// Numbers for people: 12345.5 -> "12,345.50". No currency symbol, because
// the tools return amounts in the company's own currency without naming it.
const money = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const count = new Intl.NumberFormat();

export const formatMoney = (n: number) => money.format(n);
export const formatCount = (n: number) => count.format(n);
