/** The last view open outside Settings, where its Close button goes back to. */
let last = '/';

export function rememberView(href: string): void {
  if (!/^\/settings(?:[/?#]|$)/.test(href)) last = href;
}

export const lastView = (): string => last;
